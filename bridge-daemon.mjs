#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const configPath =
  process.env.TB_MCP_CONFIG_PATH || path.join(__dirname, "config.json");
const config = JSON.parse(fs.readFileSync(configPath, "utf8"));

const HOST = config.host || "127.0.0.1";
const PORT = Number(process.env.TB_MCP_PORT || config.port || 45871);
const SECRET_TOKEN = String(config.token);
const ALLOW_TEST_CLIENT = process.env.TB_MCP_ALLOW_TEST_CLIENT === "1";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_FRAME_BYTES = 32 * 1024 * 1024; // 32 MiB cap

function verifyToken(candidate) {
  if (typeof candidate !== "string") return false;
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(SECRET_TOKEN, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function encodeWsFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

class WsConnection {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.closed = false;
    this.authenticated = false;
    this.connectedAt = null;
    this.lastSeenAt = Date.now();
    this.info = null;

    socket.setNoDelay(true);
    socket.on("data", (chunk) => this._onData(chunk));
    socket.on("close", () => this._onClose());
    socket.on("error", () => this._onClose());
  }

  sendText(text) {
    if (this.closed) return;
    const payload = Buffer.from(text, "utf8");
    this.socket.write(encodeWsFrame(0x1, payload));
  }

  sendJson(obj) {
    this.sendText(JSON.stringify(obj));
  }

  ping() {
    if (this.closed) return;
    this.socket.write(encodeWsFrame(0x9, Buffer.alloc(0)));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket.write(encodeWsFrame(0x8, Buffer.alloc(0)));
    } catch (_) {
      // ignore
    }
    this.socket.destroy();
    if (this.onClose) this.onClose();
  }

  _onClose() {
    if (this.closed) return;
    this.closed = true;
    if (this.onClose) this.onClose();
  }

  _onData(chunk) {
    if (this.closed) return;
    this.lastSeenAt = Date.now();
    this.buffer =
      this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

    while (this.buffer.length >= 2) {
      const byte0 = this.buffer[0];
      const byte1 = this.buffer[1];
      const fin = (byte0 & 0x80) !== 0;
      const opcode = byte0 & 0x0f;
      const masked = (byte1 & 0x80) !== 0;
      let payloadLen = byte1 & 0x7f;
      let offset = 2;

      if (!masked) {
        // RFC 6455: Client-to-server frames MUST be masked
        this.close();
        return;
      }

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_FRAME_BYTES)) {
          this.close();
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_FRAME_BYTES) {
        this.close();
        return;
      }

      const frameTotal = offset + 4 + payloadLen;
      if (this.buffer.length < frameTotal) return;

      const mask = this.buffer.subarray(offset, offset + 4);
      const payload = Buffer.from(
        this.buffer.subarray(offset + 4, frameTotal)
      );
      for (let i = 0; i < payload.length; i++) {
        payload[i] ^= mask[i & 3];
      }

      this.buffer = this.buffer.subarray(frameTotal);

      // Control frames
      if (opcode === 0x8) {
        this.close();
        return;
      }
      if (opcode === 0x9) {
        this.socket.write(encodeWsFrame(0xa, payload.subarray(0, 125)));
        continue;
      }
      if (opcode === 0xa) {
        continue;
      }

      // Data frames
      if (opcode === 0x1 || opcode === 0x2) {
        this.fragmentOpcode = opcode;
        this.fragments = [payload];
      } else if (opcode === 0x0) {
        if (this.fragments.length === 0) {
          this.close();
          return;
        }
        this.fragments.push(payload);
      } else {
        this.close();
        return;
      }

      if (fin) {
        const fullPayload =
          this.fragments.length === 1
            ? this.fragments[0]
            : Buffer.concat(this.fragments);
        const totalSize = fullPayload.length;
        this.fragments = [];
        if (totalSize > MAX_FRAME_BYTES) {
          this.close();
          return;
        }
        if (this.fragmentOpcode === 0x1 && this.onMessage) {
          this.onMessage(fullPayload.toString("utf8"));
        }
      }
    }
  }
}

let activeClient = null;
const pendingRequests = new Map();
const connectWaiters = new Set();

function notifyConnected() {
  for (const waiter of connectWaiters) {
    waiter.resolve(activeClient);
  }
  connectWaiters.clear();
}

function waitForAddonConnection(timeoutMs) {
  if (activeClient && activeClient.authenticated && !activeClient.closed) {
    return Promise.resolve(activeClient);
  }
  if (!timeoutMs || timeoutMs <= 0) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const waiter = {
      resolve: (client) => {
        clearTimeout(timer);
        connectWaiters.delete(waiter);
        resolve(client);
      },
    };
    const timer = setTimeout(() => {
      connectWaiters.delete(waiter);
      resolve(null);
    }, timeoutMs);
    connectWaiters.add(waiter);
  });
}

function rejectAllPending(reason) {
  for (const [id, entry] of pendingRequests.entries()) {
    clearTimeout(entry.timer);
    entry.reject(new Error(reason));
    pendingRequests.delete(id);
  }
}

function callAddon(action, params = {}, timeoutMs = 30000) {
  if (!activeClient || !activeClient.authenticated || activeClient.closed) {
    return Promise.reject(
      new Error(
        "Thunderbird MCP Bridge add-on is not connected. Make sure Thunderbird is running and thunderbird-mcp-bridge.xpi is installed."
      )
    );
  }

  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingRequests.delete(id);
      reject(new Error(`Timed out waiting for Thunderbird action '${action}'`));
    }, timeoutMs);

    pendingRequests.set(id, { resolve, reject, timer });
    activeClient.sendJson({
      type: "request",
      id,
      action,
      params,
    });
  });
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sendHttpJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  // Block all browser cross-origin requests immediately
  if (req.headers.origin) {
    sendHttpJson(res, 403, { ok: false, error: "Browser origins forbidden" });
    return;
  }

  const authHeader = req.headers.authorization || "";
  const token = authHeader.startsWith("Bearer ")
    ? authHeader.slice("Bearer ".length)
    : "";
  if (!verifyToken(token)) {
    sendHttpJson(res, 401, { ok: false, error: "Unauthorized" });
    return;
  }

  if (req.method === "GET" && req.url === "/health") {
    const connected = Boolean(
      activeClient && activeClient.authenticated && !activeClient.closed
    );
    sendHttpJson(res, 200, {
      ok: true,
      pid: process.pid,
      host: HOST,
      port: PORT,
      addonConnected: connected,
      connectedAt: connected ? activeClient.connectedAt : null,
      addonInfo: connected ? activeClient.info : null,
    });
    return;
  }

  if (req.method === "POST" && req.url === "/rpc") {
    let payload;
    try {
      payload = await readJsonBody(req);
    } catch (err) {
      sendHttpJson(res, 400, { ok: false, error: err.message });
      return;
    }

    const waitMs =
      payload.waitForConnectMs !== undefined
        ? Number(payload.waitForConnectMs)
        : 3500;
    await waitForAddonConnection(waitMs);

    try {
      const result = await callAddon(
        payload.action,
        payload.params || {},
        Number(payload.timeoutMs) || 30000
      );
      sendHttpJson(res, 200, { ok: true, result });
    } catch (err) {
      sendHttpJson(res, 502, {
        ok: false,
        error: err?.message || String(err),
      });
    }
    return;
  }

  sendHttpJson(res, 404, { ok: false, error: "Not found" });
});

server.on("upgrade", (req, socket) => {
  if (req.url !== "/ws") {
    socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
    socket.destroy();
    return;
  }

  const origin = req.headers.origin || "";
  const validOrigin =
    origin.startsWith("moz-extension://") ||
    (ALLOW_TEST_CLIENT && (origin === "" || origin === "http://127.0.0.1"));

  if (!validOrigin) {
    socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
    socket.destroy();
    return;
  }

  const wsKey = req.headers["sec-websocket-key"];
  if (!wsKey) {
    socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
    socket.destroy();
    return;
  }

  const acceptKey = crypto
    .createHash("sha1")
    .update(wsKey + WS_GUID)
    .digest("base64");

  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${acceptKey}`,
      "\r\n",
    ].join("\r\n")
  );

  const conn = new WsConnection(socket);

  // Require valid auth message within 5 seconds
  const authTimer = setTimeout(() => {
    if (!conn.authenticated) {
      conn.close();
    }
  }, 5000);

  conn.onMessage = (rawText) => {
    let msg;
    try {
      msg = JSON.parse(rawText);
    } catch (_) {
      return;
    }

    if (!conn.authenticated) {
      if (msg?.type === "auth" && verifyToken(msg.token)) {
        clearTimeout(authTimer);
        conn.authenticated = true;
        conn.connectedAt = new Date().toISOString();
        conn.info = {
          extensionId: msg.extensionId || null,
          version: msg.version || null,
          origin: origin || null,
        };

        if (activeClient && activeClient !== conn) {
          const prev = activeClient;
          activeClient = conn;
          prev.close();
        } else {
          activeClient = conn;
        }

        conn.sendJson({ type: "auth_ok", ts: Date.now() });
        notifyConnected();
      } else {
        conn.close();
      }
      return;
    }

    if (msg?.type === "heartbeat") {
      return;
    }

    if (msg?.type === "response" && msg.id) {
      const pending = pendingRequests.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      pendingRequests.delete(msg.id);
      if (msg.ok) {
        pending.resolve(msg.result);
      } else {
        pending.reject(new Error(msg.error || "Unknown Thunderbird error"));
      }
    }
  };

  conn.onClose = () => {
    clearTimeout(authTimer);
    if (activeClient === conn) {
      activeClient = null;
      rejectAllPending("Thunderbird add-on WebSocket disconnected");
    }
  };
});

setInterval(() => {
  if (activeClient && activeClient.authenticated && !activeClient.closed) {
    activeClient.ping();
  }
}, 20000).unref();

server.listen(PORT, HOST, () => {
  console.error(
    `[thunderbird-mcp-bridge] Listening on http://${HOST}:${PORT} (PID ${process.pid})`
  );
});
