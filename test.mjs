#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(
  fs.readFileSync(path.join(__dirname, "config.json"), "utf8")
);
const TEST_PORT = 45879;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function runTests() {
  // 1. Start bridge-daemon on TEST_PORT
  const daemon = spawn(
    process.execPath,
    [path.join(__dirname, "bridge-daemon.mjs")],
    {
      env: {
        ...process.env,
        TB_MCP_PORT: String(TEST_PORT),
        TB_MCP_ALLOW_TEST_CLIENT: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );

  try {
    await sleep(350);

    // 2. Security tests
    const badOriginRes = await fetch(`http://127.0.0.1:${TEST_PORT}/health`, {
      headers: {
        Authorization: `Bearer ${config.token}`,
        Origin: "https://evil.example.com",
      },
    });
    assert.equal(badOriginRes.status, 403, "Must block browser Origin header");

    const badAuthRes = await fetch(`http://127.0.0.1:${TEST_PORT}/health`, {
      headers: { Authorization: "Bearer wrong-token" },
    });
    assert.equal(badAuthRes.status, 401, "Must reject invalid bearer token");

    // 3. Load actual addon/background.js inside a VM context with mocked Thunderbird messenger API
    const inboxFolder = {
      id: "account1://INBOX",
      accountId: "account1",
      name: "Inbox",
      path: "/INBOX",
      specialUse: ["inbox"],
    };
    const sentFolder = {
      id: "account1://Sent",
      accountId: "account1",
      name: "Sent",
      path: "/Sent",
      specialUse: ["sent"],
    };
    const receiptsFolder = {
      id: "account1://Receipts",
      accountId: "account1",
      name: "Receipts",
      path: "/Receipts",
      specialUse: [],
    };

    const largeBody = "Line of invoice details 1234567890.\n".repeat(3200); // >110 KB (>64KB WS frame test!)

    const mockMessages = new Map([
      [
        101,
        {
          id: 101,
          headerMessageId: "inv801-1@jsservices.example",
          subject: "Invoice 801 due from J&S services solutions LLC - $280.00",
          author: "billing@jsservices.example",
          recipients: ["gman@example.com"],
          date: new Date("2026-12-10T14:00:00Z"),
          read: true,
          flagged: false,
          tags: [],
          folder: inboxFolder,
          headers: {
            "message-id": ["<inv801-1@jsservices.example>"],
          },
          body: largeBody,
        },
      ],
      [
        102,
        {
          id: 102,
          headerMessageId: "inv801-2@example.com",
          subject: "Re: Invoice 801 due from J&S services solutions LLC - $280.00",
          author: "gman@example.com",
          recipients: ["billing@jsservices.example"],
          date: new Date("2026-12-10T15:30:00Z"),
          read: true,
          flagged: false,
          tags: [],
          folder: sentFolder,
          headers: {
            "message-id": ["<inv801-2@example.com>"],
            "in-reply-to": ["<inv801-1@jsservices.example>"],
            references: ["<inv801-1@jsservices.example>"],
          },
          body: "Just paid $280.00, please confirm receipt.",
        },
      ],
      [
        103,
        {
          id: 103,
          headerMessageId: "inv801-3@jsservices.example",
          subject: "Re: Invoice 801 due from J&S services solutions LLC - $280.00",
          author: "billing@jsservices.example",
          recipients: ["gman@example.com"],
          date: new Date("2026-12-10T16:00:00Z"),
          read: false,
          flagged: false,
          tags: [],
          folder: inboxFolder,
          headers: {
            "message-id": ["<inv801-3@jsservices.example>"],
            "in-reply-to": ["<inv801-2@example.com>"],
            references: [
              "<inv801-1@jsservices.example> <inv801-2@example.com>",
            ],
          },
          body: "Payment received in full—thank you!",
        },
      ],
    ]);

    let lastMoveOptions = null;
    const mockMessenger = {
      runtime: {
        id: "antigravity-mcp-bridge@local",
        getManifest: () => ({ version: "1.0.0" }),
      },
      accounts: {
        list: async () => [
          {
            id: "account1",
            name: "gman@example.com",
            type: "imap",
            identities: [{ id: "id1", name: "Gman", email: "gman@example.com" }],
            rootFolder: {
              id: "account1://",
              accountId: "account1",
              name: "Root",
              path: "/",
              isRoot: true,
              subFolders: [inboxFolder, sentFolder, receiptsFolder],
            },
            folders: [inboxFolder, sentFolder, receiptsFolder],
          },
        ],
      },
      messages: {
        tags: {
          list: async () => [{ key: "$label1", tag: "Important", color: "#ff0000" }],
        },
        query: async (q) => {
          let all = Array.from(mockMessages.values());
          if (q.headerMessageId) {
            all = all.filter((m) => m.headerMessageId === q.headerMessageId);
          }
          if (q.subject) {
            const needle = q.subject.toLowerCase();
            all = all.filter((m) => m.subject.toLowerCase().includes(needle));
          }
          return { id: null, messages: all };
        },
        get: async (id) => {
          const m = mockMessages.get(id);
          if (!m) throw new Error(`No message ${id}`);
          return m;
        },
        getHeaders: async (id) => mockMessages.get(id)?.headers || {},
        listInlineTextParts: async (id) => [
          { contentType: "text/plain", content: mockMessages.get(id)?.body || "" },
        ],
        listAttachments: async () => [],
        move: async (ids, destId, opts) => {
          lastMoveOptions = opts;
          for (const id of ids) {
            const m = mockMessages.get(id);
            if (m && destId === receiptsFolder.id) {
              m.folder = receiptsFolder;
            }
          }
        },
        abortList: async () => {},
        continueList: async () => ({ id: null, messages: [] }),
      },
      messengerUtilities: {
        convertToPlainText: async (s) => s,
      },
    };

    const sandbox = {
      WebSocket: globalThis.WebSocket,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      console,
      BRIDGE_CONFIG: {
        wsUrl: `ws://127.0.0.1:${TEST_PORT}/ws`,
        token: config.token,
      },
      messenger: mockMessenger,
    };

    const bgCode = fs.readFileSync(
      path.join(__dirname, "addon", "background.js"),
      "utf8"
    );
    vm.runInNewContext(bgCode, sandbox, { filename: "background.js" });

    await sleep(300);

    // 4. Spawn mcp-server.mjs and run full Invoice 801 workflow over stdio MCP
    const mcp = spawn(
      process.execPath,
      [path.join(__dirname, "mcp-server.mjs")],
      {
        env: { ...process.env, TB_MCP_PORT: String(TEST_PORT) },
        stdio: ["pipe", "pipe", "pipe"],
      }
    );

    const rl = readline.createInterface({ input: mcp.stdout });
    const pending = new Map();
    rl.on("line", (line) => {
      const msg = JSON.parse(line);
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    });

    let reqSeq = 1;
    const rpc = (method, params = {}) =>
      new Promise((resolve) => {
        const id = reqSeq++;
        pending.set(id, resolve);
        mcp.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"
        );
      });

    const initRes = await rpc("initialize", { protocolVersion: "2025-03-26" });
    assert.equal(initRes.result.protocolVersion, "2025-03-26");

    const listRes = await rpc("tools/list");
    assert.equal(listRes.result.tools.length, 11);

    const statusCall = await rpc("tools/call", {
      name: "get_status",
      arguments: {},
    });
    const statusData = JSON.parse(statusCall.result.content[0].text);
    assert.equal(statusData.addonConnected, true);

    // Search for Invoice 801
    const searchCall = await rpc("tools/call", {
      name: "search_messages",
      arguments: {
        subject: "Invoice 801 due from J&S services solutions LLC - $280.00",
      },
    });
    const searchData = JSON.parse(searchCall.result.content[0].text);
    assert.ok(searchData.messages.length >= 1);

    // Expand full email chain starting from seed message 101 (proving forward reply discovery!)
    const threadCall = await rpc("tools/call", {
      name: "get_thread",
      arguments: { messageId: 101 },
    });
    const threadData = JSON.parse(threadCall.result.content[0].text);
    assert.deepEqual(
      threadData.messageIds,
      [101, 102, 103],
      "Must discover entire 3-message email chain including downstream replies"
    );

    // Read >100KB message body to test >64KB 64-bit WebSocket frames
    const msgCall = await rpc("tools/call", {
      name: "get_message",
      arguments: { messageId: 101, maxBodyLength: 150000 },
    });
    const msgData = JSON.parse(msgCall.result.content[0].text);
    assert.ok(
      msgData.body.length > 100000,
      "Must cleanly transmit >100KB payload across 64-bit WebSocket frames"
    );

    // Find Receipts folder
    const foldersCall = await rpc("tools/call", {
      name: "list_accounts_and_folders",
      arguments: { folderNameFilter: "Receipts" },
    });
    const foldersData = JSON.parse(foldersCall.result.content[0].text);
    assert.equal(foldersData.matchedFolders.length, 1);
    assert.equal(foldersData.matchedFolders[0].id, "account1://Receipts");

    // Move entire chain to Receipts
    const moveCall = await rpc("tools/call", {
      name: "move_messages",
      arguments: {
        messageIds: threadData.messageIds,
        destinationFolderId: foldersData.matchedFolders[0].id,
      },
    });
    const moveData = JSON.parse(moveCall.result.content[0].text);
    assert.equal(moveData.count, 3);
    assert.equal(lastMoveOptions?.isUserAction, true);
    assert.equal(mockMessages.get(101).folder.id, "account1://Receipts");
    assert.equal(mockMessages.get(103).folder.id, "account1://Receipts");

    mcp.kill();
    console.log("ALL END-TO-END TESTS PASSED!");
  } finally {
    daemon.kill();
  }
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("TEST FAILED:", err);
    process.exit(1);
  });
