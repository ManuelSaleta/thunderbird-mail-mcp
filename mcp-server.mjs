#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  buildConditionString,
  discoverMailServers,
  findProfileDir,
  parseFilterRulesDat,
  resolveServer,
  serializeFilterRulesDat,
} from "./filters.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const configPath =
  process.env.TB_MCP_CONFIG_PATH || path.join(__dirname, "config.json");
const config = JSON.parse(fs.readFileSync(configPath, "utf8"));

const HOST = config.host || "127.0.0.1";
const PORT = Number(process.env.TB_MCP_PORT || config.port || 45871);
const BASE_URL = `http://${HOST}:${PORT}`;
const AUTH_HEADERS = {
  Authorization: `Bearer ${config.token}`,
  "Content-Type": "application/json",
};

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchBridgeHealth() {
  const res = await fetch(`${BASE_URL}/health`, {
    method: "GET",
    headers: { Authorization: AUTH_HEADERS.Authorization },
    signal: AbortSignal.timeout(1500),
  });
  if (!res.ok) {
    throw new Error(`Bridge health check HTTP ${res.status}`);
  }
  return res.json();
}

async function ensureBridgeDaemon() {
  try {
    return await fetchBridgeHealth();
  } catch (_) {
    // Spawn bridge-daemon.mjs detached
    const daemonScript = path.join(__dirname, "bridge-daemon.mjs");
    const child = spawn(process.execPath, [daemonScript], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, TB_MCP_CONFIG_PATH: configPath },
    });
    child.unref();

    const deadline = Date.now() + 3500;
    let lastErr;
    while (Date.now() < deadline) {
      await sleep(120);
      try {
        return await fetchBridgeHealth();
      } catch (err) {
        lastErr = err;
      }
    }
    throw new Error(
      `Failed to start thunderbird-mcp bridge daemon: ${lastErr?.message || lastErr}`
    );
  }
}

function isThunderbirdProcessRunning() {
  try {
    const out = execFileSync("pgrep", ["-af", "thunderbird"], {
      encoding: "utf8",
    });
    return out
      .split("\n")
      .some(
        (line) =>
          line.includes("/thunderbird") && !line.includes("thunderbird-mcp")
      );
  } catch (_) {
    return false;
  }
}

function getThunderbirdMainPids() {
  try {
    const out = execFileSync("pgrep", ["-af", "thunderbird"], { encoding: "utf8" });
    return out
      .split("\n")
      .map((l) => l.trim())
      .filter(
        (l) =>
          /\/thunderbird\/thunderbird(\s|$)/.test(l) &&
          !l.includes("-contentproc") &&
          !l.includes("thunderbird-mcp")
      )
      .map((l) => Number(l.split(/\s+/)[0]))
      .filter((n) => Number.isInteger(n) && n > 0);
  } catch (_) {
    return [];
  }
}

async function quitThunderbirdGracefully(timeoutMs = 25000) {
  const pids = getThunderbirdMainPids();
  if (pids.length === 0) return { wasRunning: false };
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch (_) {
      // already gone
    }
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(400);
    if (!isThunderbirdProcessRunning()) return { wasRunning: true, exited: true };
  }
  throw new Error(
    "Thunderbird did not exit within the timeout; refusing to force-kill. Close it manually and retry."
  );
}

async function startThunderbirdAndWait(timeoutMs = 25000) {
  const child = spawn("flatpak", ["run", "net.thunderbird.Thunderbird"], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  const deadline = Date.now() + timeoutMs;
  let health = null;
  while (Date.now() < deadline) {
    await sleep(700);
    try {
      health = await ensureBridgeDaemon();
      if (health.addonConnected) break;
    } catch (_) {
      // keep waiting
    }
  }
  return health;
}

function loadFilterFile(server) {
  const content = fs.existsSync(server.filterFile)
    ? fs.readFileSync(server.filterFile, "utf8")
    : 'version="9"\nlogging="no"\n';
  return parseFilterRulesDat(content);
}

function writeFilterFile(server, parsed) {
  if (fs.existsSync(server.filterFile)) {
    const backup = `${server.filterFile}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    fs.copyFileSync(server.filterFile, backup);
  }
  fs.mkdirSync(path.dirname(server.filterFile), { recursive: true });
  const tmp = `${server.filterFile}.tmp`;
  fs.writeFileSync(tmp, serializeFilterRulesDat(parsed));
  fs.renameSync(tmp, server.filterFile);
}

function folderIdToUri(server, folderId) {
  // MCP folder IDs look like "account1://Receipts/Coinbase"; Thunderbird filter URIs need the server base URI.
  // Thunderbird stores folder URIs with literal path characters (e.g. "[Gmail]/All Mail").
  const pathPart = String(folderId).replace(/^[^:]+:\/\//, "").replace(/^\/+/, "");
  return `${server.baseUri}/${pathPart}`;
}

async function withThunderbirdStopped(applyNow, fn) {
  if (!applyNow || !isThunderbirdProcessRunning()) {
    const result = await fn();
    return { ...result, thunderbirdRestarted: false };
  }
  await quitThunderbirdGracefully();
  let result;
  let health = null;
  try {
    result = await fn();
  } finally {
    health = await startThunderbirdAndWait();
  }
  return { ...result, thunderbirdRestarted: true, addonReconnected: Boolean(health?.addonConnected) };
}

async function callThunderbirdAction(action, params = {}, timeoutMs = 30000) {
  await ensureBridgeDaemon();
  const res = await fetch(`${BASE_URL}/rpc`, {
    method: "POST",
    headers: AUTH_HEADERS,
    body: JSON.stringify({
      action,
      params,
      timeoutMs,
      waitForConnectMs: 4000,
    }),
    signal: AbortSignal.timeout(timeoutMs + 6000),
  });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    throw new Error(data.error || `RPC HTTP ${res.status}`);
  }
  return data.result;
}

const TOOLS = [
  {
    name: "get_status",
    description:
      "Check Thunderbird MCP Bridge connection status and whether Thunderbird is running. Optionally launch Flatpak Thunderbird if closed.",
    inputSchema: {
      type: "object",
      properties: {
        launchThunderbird: {
          type: "boolean",
          description:
            "If true and Thunderbird is not running, launch 'flatpak run net.thunderbird.Thunderbird' and wait up to 12s for the add-on to connect.",
        },
      },
      required: [],
    },
  },
  {
    name: "list_accounts_and_folders",
    description:
      "List Thunderbird mail accounts, identities, and full folder trees (including folder IDs needed for search_messages, move_messages, or create_folder).",
    inputSchema: {
      type: "object",
      properties: {
        accountId: {
          type: "string",
          description: "Optional account ID to filter to a single account.",
        },
        folderNameFilter: {
          type: "string",
          description:
            "Optional case-insensitive substring filter (e.g. 'Receipts') to also return a flat matchedFolders list.",
        },
      },
      required: [],
    },
  },
  {
    name: "create_folder",
    description:
      "Create a new mail folder under a specified parent folder ID (or an account's rootFolder.id).",
    inputSchema: {
      type: "object",
      properties: {
        parentFolderId: {
          type: "string",
          description:
            "Parent MailFolderId (e.g. account rootFolder.id or an existing folder's id).",
        },
        name: {
          type: "string",
          description: "Name of the new folder to create (e.g. 'Receipts').",
        },
      },
      required: ["parentFolderId", "name"],
    },
  },
  {
    name: "list_tags",
    description:
      "List all available Thunderbird message tags (keys, display tag names, and colors).",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    name: "search_messages",
    description:
      "Search emails in Thunderbird by subject, author/sender, recipients, body, fullText, headerMessageId, folderId, accountId, date range, unread/flagged/attachment status, or tag.",
    inputSchema: {
      type: "object",
      properties: {
        subject: {
          type: "string",
          description: "Substring to match in the Subject line.",
        },
        author: {
          type: "string",
          description: "Sender name or email address to match.",
        },
        recipients: {
          type: "string",
          description: "Recipient name or email address to match.",
        },
        body: {
          type: "string",
          description: "Substring to match in the message body.",
        },
        fullText: {
          type: "string",
          description: "Full-text search string across message fields.",
        },
        headerMessageId: {
          type: "string",
          description: "Exact RFC-5322 Message-ID header (with or without <>).",
        },
        accountId: {
          type: "string",
          description: "Limit search to a specific account ID.",
        },
        folderId: {
          type: "string",
          description: "Limit search to a specific MailFolderId.",
        },
        includeSubFolders: {
          type: "boolean",
          description: "When folderId is set, also search subfolders.",
        },
        unread: {
          type: "boolean",
          description: "Filter by unread status.",
        },
        flagged: {
          type: "boolean",
          description: "Filter by starred/flagged status.",
        },
        attachment: {
          type: "boolean",
          description: "Filter by whether the message has attachments.",
        },
        fromDate: {
          type: "string",
          description: "ISO-8601 start date/time filter (e.g. '2026-01-01').",
        },
        toDate: {
          type: "string",
          description: "ISO-8601 end date/time filter.",
        },
        tag: {
          type: "string",
          description: "Thunderbird tag key to match (see list_tags).",
        },
        online: {
          type: "boolean",
          description: "Query online IMAP server directly if supported.",
        },
        limit: {
          type: "integer",
          description: "Max messages to return (1-500, default 50).",
        },
      },
      required: [],
    },
  },
  {
    name: "get_thread",
    description:
      "Retrieve the complete email chain / conversation thread for a messageId (or headerMessageId), traversing RFC-5322 Message-ID, In-Reply-To, and References headers plus normalized thread subjects across folders.",
    inputSchema: {
      type: "object",
      properties: {
        messageId: {
          type: "integer",
          description:
            "Numeric Thunderbird message ID from search_messages (provide messageId or headerMessageId).",
        },
        headerMessageId: {
          type: "string",
          description:
            "Alternative RFC-5322 Message-ID string if numeric messageId is not provided.",
        },
        includeSubjectMatches: {
          type: "boolean",
          description:
            "Also include messages in the same account with the exact same normalized base subject (default true).",
        },
        includeTrash: {
          type: "boolean",
          description:
            "Include messages located in Trash or Junk folders (default false).",
        },
        crossAccounts: {
          type: "boolean",
          description:
            "Search across all Thunderbird accounts instead of restricting to the seed message's account (default false).",
        },
      },
      required: [],
    },
  },
  {
    name: "get_message",
    description:
      "Read a specific email's full plain-text content, selected headers, and attachment list.",
    inputSchema: {
      type: "object",
      properties: {
        messageId: {
          type: "integer",
          description: "Numeric Thunderbird message ID.",
        },
        maxBodyLength: {
          type: "integer",
          description:
            "Maximum body characters to return (500-200000, default 25000).",
        },
      },
      required: ["messageId"],
    },
  },
  {
    name: "move_messages",
    description:
      "Move (or copy) one or more emails (such as an entire email chain from get_thread) into a destination Thunderbird folder. Recorded as a user action so Ctrl+Z Undo works in Thunderbird and syncs upstream via IMAP.",
    inputSchema: {
      type: "object",
      properties: {
        messageIds: {
          type: "array",
          items: { type: "integer" },
          description: "Array of numeric Thunderbird message IDs to move.",
        },
        destinationFolderId: {
          type: "string",
          description:
            "Target MailFolderId (from list_accounts_and_folders).",
        },
        copyOnly: {
          type: "boolean",
          description:
            "If true, copy messages instead of moving them (default false).",
        },
      },
      required: ["messageIds", "destinationFolderId"],
    },
  },
  {
    name: "archive_messages",
    description:
      "Archive one or more emails using Thunderbird's built-in archive settings.",
    inputSchema: {
      type: "object",
      properties: {
        messageIds: {
          type: "array",
          items: { type: "integer" },
          description: "Array of numeric Thunderbird message IDs to archive.",
        },
      },
      required: ["messageIds"],
    },
  },
  {
    name: "update_messages",
    description:
      "Update read/unread status, starred/flagged status, junk flag, or tags on one or more emails.",
    inputSchema: {
      type: "object",
      properties: {
        messageIds: {
          type: "array",
          items: { type: "integer" },
          description: "Array of numeric Thunderbird message IDs to update.",
        },
        read: {
          type: "boolean",
          description: "Set read (true) or unread (false).",
        },
        flagged: {
          type: "boolean",
          description: "Set starred/flagged (true) or unflagged (false).",
        },
        junk: {
          type: "boolean",
          description: "Mark as junk (true) or not junk (false).",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description:
            "Full array of Thunderbird tag keys to set on the messages.",
        },
      },
      required: ["messageIds"],
    },
  },
  {
    name: "open_compose",
    description:
      "Open a Thunderbird compose window for a new email, reply, reply-all, or forward (optionally saving as a draft). Never sends automatically—the user always reviews and clicks Send.",
    inputSchema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["new", "reply", "replyAll", "forward"],
          description: "Compose mode (default 'new').",
        },
        messageId: {
          type: "integer",
          description:
            "Message ID being replied to or forwarded (required for reply/replyAll/forward).",
        },
        to: {
          type: "array",
          items: { type: "string" },
          description: "To recipients (e.g. ['Alice <alice@example.com>']).",
        },
        cc: {
          type: "array",
          items: { type: "string" },
          description: "CC recipients.",
        },
        bcc: {
          type: "array",
          items: { type: "string" },
          description: "BCC recipients.",
        },
        subject: {
          type: "string",
          description: "Email subject line.",
        },
        plainTextBody: {
          type: "string",
          description: "Plain-text body content.",
        },
        htmlBody: {
          type: "string",
          description: "HTML body content (used if plainTextBody is omitted).",
        },
        identityId: {
          type: "string",
          description: "Optional sender identity ID from list_accounts_and_folders.",
        },
        saveAsDraft: {
          type: "boolean",
          description: "Also immediately save the opened compose message to Drafts.",
        },
      },
      required: [],
    },
  },
  {
    name: "get_headers",
    description:
      "Fetch raw RFC-5322 headers (e.g. authentication-results, received-spf, return-path, reply-to, list-unsubscribe) for one or more messages. Useful for spam/phishing verification.",
    inputSchema: {
      type: "object",
      properties: {
        messageIds: { type: "array", items: { type: "integer" } },
        keys: {
          type: "array",
          items: { type: "string" },
          description: "Optional lowercase header names to return (default: all headers).",
        },
      },
      required: ["messageIds"],
    },
  },
  {
    name: "list_filters",
    description:
      "List native Thunderbird message filters (Tools > Message Filters) from msgFilterRules.dat for one or all accounts.",
    inputSchema: {
      type: "object",
      properties: {
        account: { type: "string", description: "Account email (e.g. manny2206@gmail.com). Omit for all." },
      },
      required: [],
    },
  },
  {
    name: "add_filter",
    description:
      "Create or replace a native Thunderbird message filter (runs on new mail, manually, and periodically). Thunderbird only loads filters at startup, so by default this gracefully quits Thunderbird, writes the filter (with a timestamped backup), and relaunches it.",
    inputSchema: {
      type: "object",
      properties: {
        account: { type: "string", description: "Account email, e.g. manny2206@gmail.com" },
        name: { type: "string", description: "Filter name (replaces an existing filter with the same name)." },
        matchMode: { type: "string", enum: ["all", "any"], description: "Match all conditions (AND) or any (OR)." },
        conditions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              field: { type: "string", description: "from | to | cc | to or cc | subject | body" },
              op: { type: "string", description: "contains | doesn't contain | is | isn't | begins with | ends with" },
              value: { type: "string" },
            },
            required: ["field", "value"],
          },
        },
        destinationFolderId: { type: "string", description: "Target folder ID, e.g. account1://Receipts/Coinbase" },
        copyInstead: { type: "boolean" },
        markRead: { type: "boolean" },
        tagKey: { type: "string" },
        periodic: { type: "boolean", description: "Also run periodically (default true)." },
        applyNow: { type: "boolean", description: "Restart Thunderbird to load immediately (default true)." },
      },
      required: ["account", "name", "conditions"],
    },
  },
  {
    name: "delete_filter",
    description: "Delete a native Thunderbird message filter by name (restarts Thunderbird by default to apply).",
    inputSchema: {
      type: "object",
      properties: {
        account: { type: "string" },
        name: { type: "string" },
        applyNow: { type: "boolean" },
      },
      required: ["account", "name"],
    },
  },
  {
    name: "restart_thunderbird",
    description: "Gracefully quit (SIGTERM, never force-kill) and relaunch Thunderbird, waiting for the MCP add-on to reconnect.",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
];

async function executeFilterTool(name, args) {
  if (name === "list_filters") {
    const servers = args.account
      ? [resolveServer(args.account)]
      : discoverMailServers(findProfileDir());
    return {
      accounts: servers.map((s) => ({
        account: s.userName || s.hostname,
        filterFile: s.filterFile,
        filters: loadFilterFile(s).rules,
      })),
    };
  }

  if (name === "add_filter") {
    const server = resolveServer(args.account);
    if (!args.name) throw new Error("name is required");
    if (!args.destinationFolderId && !args.markRead && !args.tagKey) {
      throw new Error("Provide destinationFolderId and/or markRead/tagKey actions.");
    }
    const condition = buildConditionString(args.matchMode || "all", args.conditions);
    const actions = [];
    if (args.destinationFolderId) {
      actions.push({
        action: args.copyInstead ? "Copy to folder" : "Move to folder",
        actionValue: folderIdToUri(server, args.destinationFolderId),
      });
    }
    if (args.markRead) actions.push({ action: "Mark read" });
    if (args.tagKey) actions.push({ action: "AddTag", actionValue: String(args.tagKey) });
    // 1 InboxRule (new mail) + 16 Manual (Run Now) + 256 Periodic
    const type = String(1 | 16 | (args.periodic === false ? 0 : 256));

    return withThunderbirdStopped(args.applyNow !== false, async () => {
      const parsed = loadFilterFile(server);
      const existingIdx = parsed.rules.findIndex((r) => r.name === args.name);
      const rule = { name: args.name, enabled: "yes", type, actions, condition };
      if (existingIdx >= 0) parsed.rules[existingIdx] = rule;
      else parsed.rules.push(rule);
      writeFilterFile(server, parsed);
      return { written: rule, replacedExisting: existingIdx >= 0, filterFile: server.filterFile };
    });
  }

  if (name === "delete_filter") {
    const server = resolveServer(args.account);
    return withThunderbirdStopped(args.applyNow !== false, async () => {
      const parsed = loadFilterFile(server);
      const before = parsed.rules.length;
      parsed.rules = parsed.rules.filter((r) => r.name !== args.name);
      if (parsed.rules.length === before) throw new Error(`No filter named '${args.name}'`);
      writeFilterFile(server, parsed);
      return { deleted: args.name, filterFile: server.filterFile };
    });
  }

  if (name === "restart_thunderbird") {
    const quit = await quitThunderbirdGracefully();
    const health = await startThunderbirdAndWait();
    return { ...quit, addonReconnected: Boolean(health?.addonConnected) };
  }

  return null;
}

async function executeTool(name, args = {}) {
  const filterResult = await executeFilterTool(name, args);
  if (filterResult !== null) return filterResult;

  if (name === "get_status") {
    let health = await ensureBridgeDaemon();
    let tbRunning = isThunderbirdProcessRunning();
    let launched = false;

    if (args.launchThunderbird && !tbRunning) {
      const child = spawn(
        "flatpak",
        ["run", "net.thunderbird.Thunderbird"],
        { detached: true, stdio: "ignore" }
      );
      child.unref();
      launched = true;
      const deadline = Date.now() + 12000;
      while (Date.now() < deadline) {
        await sleep(500);
        health = await ensureBridgeDaemon();
        if (health.addonConnected) break;
      }
      tbRunning = isThunderbirdProcessRunning();
    }

    let pingResult = null;
    if (health.addonConnected) {
      try {
        pingResult = await callThunderbirdAction("ping", {}, 5000);
      } catch (_) {
        pingResult = null;
      }
    }

    return {
      bridgeDaemonRunning: true,
      bridgePid: health.pid,
      bridgePort: health.port,
      thunderbirdProcessRunning: tbRunning,
      launchedThunderbird: launched,
      addonConnected: health.addonConnected,
      connectedAt: health.connectedAt,
      addonInfo: health.addonInfo,
      ping: pingResult,
      xpiInstallPath: path.join(
        process.env.HOME || "/home/gman",
        "Downloads",
        "thunderbird-mcp-bridge.xpi"
      ),
    };
  }

  return callThunderbirdAction(name, args);
}

function sendJsonRpc(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

async function handleJsonRpcMessage(msg) {
  if (!msg || typeof msg !== "object") return;

  const { id, method, params } = msg;

  // Notifications have no id
  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === "initialize") {
      const clientVersion = params?.protocolVersion;
      const supportedVersions = new Set(["2025-03-26", "2024-11-05"]);
      const protocolVersion = supportedVersions.has(clientVersion)
        ? clientVersion
        : "2024-11-05";

      // Warm up bridge daemon asynchronously
      ensureBridgeDaemon().catch(() => {});

      sendJsonRpc({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: "thunderbird",
            version: "1.0.0",
          },
          instructions:
            "Interact with the live running Thunderbird email client via MailExtension WebSocket bridge. To find and move an email chain: (1) call search_messages to locate a matching message, (2) call get_thread with its messageId to collect all messages in the conversation chain, (3) call list_accounts_and_folders (with folderNameFilter) to resolve the target destinationFolderId, and (4) call move_messages.",
        },
      });
      return;
    }

    if (method === "ping") {
      sendJsonRpc({ jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "tools/list") {
      sendJsonRpc({
        jsonrpc: "2.0",
        id,
        result: { tools: TOOLS },
      });
      return;
    }

    if (method === "resources/list") {
      sendJsonRpc({
        jsonrpc: "2.0",
        id,
        result: { resources: [] },
      });
      return;
    }

    if (method === "prompts/list") {
      sendJsonRpc({
        jsonrpc: "2.0",
        id,
        result: { prompts: [] },
      });
      return;
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      const toolDef = TOOLS.find((t) => t.name === toolName);
      if (!toolDef) {
        sendJsonRpc({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32602,
            message: `Unknown tool: ${toolName}`,
          },
        });
        return;
      }

      try {
        const output = await executeTool(toolName, toolArgs);
        sendJsonRpc({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify(output, null, 2),
              },
            ],
            isError: false,
          },
        });
      } catch (toolErr) {
        sendJsonRpc({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    error: toolErr?.message || String(toolErr),
                  },
                  null,
                  2
                ),
              },
            ],
            isError: true,
          },
        });
      }
      return;
    }

    sendJsonRpc({
      jsonrpc: "2.0",
      id,
      error: {
        code: -32601,
        message: `Method not found: ${method}`,
      },
    });
  } catch (err) {
    sendJsonRpc({
      jsonrpc: "2.0",
      id,
      error: {
        code: -32603,
        message: err?.message || String(err),
      },
    });
  }
}

let inFlight = 0;
let stdinClosed = false;

function maybeExit() {
  if (stdinClosed && inFlight === 0) {
    process.exit(0);
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (_) {
    return;
  }
  inFlight++;
  Promise.resolve(handleJsonRpcMessage(parsed)).finally(() => {
    inFlight--;
    maybeExit();
  });
});

rl.on("close", () => {
  stdinClosed = true;
  maybeExit();
});
