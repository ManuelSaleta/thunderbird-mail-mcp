/* global messenger, BRIDGE_CONFIG */
"use strict";

let ws = null;
let reconnectTimer = null;
let keepaliveTimer = null;
const RECONNECT_DELAY_MS = 2000;
const KEEPALIVE_INTERVAL_MS = 25000;

function formatFolder(folder, includeSubFolders = true) {
  if (!folder) return null;
  const specialUse = Array.isArray(folder.specialUse)
    ? folder.specialUse
    : folder.type
      ? [folder.type]
      : [];
  const out = {
    id: folder.id,
    accountId: folder.accountId || null,
    name: folder.name || "",
    path: folder.path || "",
    specialUse,
    isRoot: Boolean(folder.isRoot),
  };
  if (includeSubFolders && Array.isArray(folder.subFolders)) {
    out.subFolders = folder.subFolders.map((sf) => formatFolder(sf, true));
  }
  return out;
}

function flattenFolders(folders, accountInfo, out = []) {
  if (!Array.isArray(folders)) return out;
  for (const f of folders) {
    out.push({
      id: f.id,
      accountId: f.accountId || accountInfo?.id || null,
      accountName: accountInfo?.name || null,
      name: f.name || "",
      path: f.path || "",
      specialUse: Array.isArray(f.specialUse)
        ? f.specialUse
        : f.type
          ? [f.type]
          : [],
    });
    if (Array.isArray(f.subFolders) && f.subFolders.length > 0) {
      flattenFolders(f.subFolders, accountInfo, out);
    }
  }
  return out;
}

function formatMessage(msg) {
  return {
    id: msg.id,
    headerMessageId: msg.headerMessageId || null,
    subject: msg.subject || "",
    author: msg.author || "",
    recipients: msg.recipients || [],
    ccList: msg.ccList || [],
    bccList: msg.bccList || [],
    date: msg.date ? new Date(msg.date).toISOString() : null,
    read: Boolean(msg.read),
    flagged: Boolean(msg.flagged),
    junk: Boolean(msg.junk),
    tags: msg.tags || [],
    size: msg.size ?? 0,
    folder: msg.folder ? formatFolder(msg.folder, false) : null,
  };
}

async function collectMessages(listPromise, limit = 50) {
  const cap = Math.min(Math.max(Number(limit) || 50, 1), 500);
  let page = await listPromise;
  const messages = [];
  let truncated = false;

  while (page) {
    if (Array.isArray(page.messages)) {
      for (const m of page.messages) {
        messages.push(formatMessage(m));
        if (messages.length >= cap) {
          truncated = Boolean(page.id) || messages.length < page.messages.length;
          if (page.id) {
            try {
              await messenger.messages.abortList(page.id);
            } catch (_) {
              // Ignore abort errors on completed lists
            }
          }
          return { messages, count: messages.length, truncated };
        }
      }
    }
    if (!page.id) break;
    page = await messenger.messages.continueList(page.id);
  }

  return { messages, count: messages.length, truncated };
}

function stripAngleBrackets(id) {
  return String(id || "")
    .trim()
    .replace(/^<+|>+$/g, "")
    .trim();
}

function extractHeaderMessageIds(headers) {
  const ids = new Set();
  if (!headers || typeof headers !== "object") return ids;

  for (const key of ["message-id", "in-reply-to", "references"]) {
    const values = headers[key];
    if (!Array.isArray(values)) continue;
    for (const raw of values) {
      const bracketMatches = String(raw).match(/<[^>]+>/g);
      if (bracketMatches) {
        for (const token of bracketMatches) {
          const cleaned = stripAngleBrackets(token);
          if (cleaned) ids.add(cleaned);
        }
      } else {
        for (const token of String(raw).split(/\s+/)) {
          const cleaned = stripAngleBrackets(token);
          if (cleaned && cleaned.includes("@")) ids.add(cleaned);
        }
      }
    }
  }
  return ids;
}

function normalizeSubject(subject) {
  let s = String(subject || "").trim();
  const prefixRe = /^(?:\s*(?:re|fwd|fw|aw|wg|sv|vs)(?:\s*\[\d+\])?\s*:\s*)+/i;
  while (prefixRe.test(s)) {
    s = s.replace(prefixRe, "").trim();
  }
  return s.replace(/\s+/g, " ");
}

function isTrashOrJunk(msg) {
  const special = msg?.folder?.specialUse || [];
  return special.includes("trash") || special.includes("junk");
}

const ACTIONS = {
  async ping() {
    return {
      pong: true,
      extensionVersion: messenger.runtime.getManifest().version,
      timestamp: new Date().toISOString(),
    };
  },

  async list_accounts_and_folders(params) {
    const accounts = await messenger.accounts.list(true);
    const filtered = params.accountId
      ? accounts.filter((a) => a.id === params.accountId)
      : accounts;

    const formattedAccounts = filtered.map((acc) => ({
      id: acc.id,
      name: acc.name,
      type: acc.type,
      identities: (acc.identities || []).map((idn) => ({
        id: idn.id,
        name: idn.name,
        email: idn.email,
      })),
      rootFolder: acc.rootFolder ? formatFolder(acc.rootFolder, true) : null,
      folders: (acc.folders || acc.rootFolder?.subFolders || []).map((f) =>
        formatFolder(f, true)
      ),
    }));

    const result = { accounts: formattedAccounts };

    if (params.folderNameFilter) {
      const needle = String(params.folderNameFilter).toLowerCase();
      const flat = [];
      for (const acc of formattedAccounts) {
        flattenFolders(acc.folders, acc, flat);
      }
      result.matchedFolders = flat.filter(
        (f) =>
          f.name.toLowerCase().includes(needle) ||
          f.path.toLowerCase().includes(needle)
      );
    }

    return result;
  },

  async create_folder(params) {
    if (!params.parentFolderId || !params.name) {
      throw new Error("Both parentFolderId and name are required.");
    }
    const created = await messenger.folders.create(
      String(params.parentFolderId),
      String(params.name)
    );
    return { folder: formatFolder(created, false) };
  },

  async delete_folder(params) {
    if (!params.folderId) {
      throw new Error("folderId is required.");
    }
    await messenger.folders.delete(String(params.folderId));
    return { deletedFolderId: String(params.folderId) };
  },

  async list_tags() {
    const tags = await messenger.messages.tags.list();
    return { tags };
  },

  async search_messages(params) {
    const queryInfo = {};
    const stringFields = [
      "subject",
      "author",
      "recipients",
      "body",
      "fullText",
      "accountId",
      "folderId",
    ];
    for (const key of stringFields) {
      if (params[key] !== undefined && params[key] !== null && params[key] !== "") {
        queryInfo[key] = params[key];
      }
    }
    if (params.headerMessageId) {
      queryInfo.headerMessageId = stripAngleBrackets(params.headerMessageId);
    }
    for (const boolKey of [
      "includeSubFolders",
      "unread",
      "read",
      "flagged",
      "attachment",
      "online",
      "junk",
      "fromMe",
      "toMe",
    ]) {
      if (typeof params[boolKey] === "boolean") {
        queryInfo[boolKey] = params[boolKey];
      }
    }
    if (params.fromDate) {
      const d = new Date(params.fromDate);
      if (Number.isNaN(d.getTime())) {
        throw new Error(`Invalid fromDate: ${params.fromDate}`);
      }
      queryInfo.fromDate = d;
    }
    if (params.toDate) {
      const d = new Date(params.toDate);
      if (Number.isNaN(d.getTime())) {
        throw new Error(`Invalid toDate: ${params.toDate}`);
      }
      queryInfo.toDate = d;
    }
    if (params.tag) {
      queryInfo.tags = {
        mode: "all",
        tags: { [String(params.tag)]: true },
      };
    }

    return collectMessages(
      messenger.messages.query(queryInfo),
      params.limit || 50
    );
  },

  async get_thread(params) {
    let seed = null;
    if (params.messageId !== undefined && params.messageId !== null) {
      seed = await messenger.messages.get(Number(params.messageId));
    } else if (params.headerMessageId) {
      const res = await collectMessages(
        messenger.messages.query({
          headerMessageId: stripAngleBrackets(params.headerMessageId),
        }),
        1
      );
      if (res.messages.length > 0) {
        seed = await messenger.messages.get(res.messages[0].id);
      }
    }
    if (!seed) {
      throw new Error("Seed message not found for get_thread.");
    }

    const accountId = seed.folder?.accountId || undefined;
    const includeTrash = Boolean(params.includeTrash);
    const includeDifferentAccount = Boolean(params.crossAccounts);
    const queryScope =
      accountId && !includeDifferentAccount ? { accountId } : {};

    const foundById = new Map();
    const matchReasons = new Map();
    const knownHeaderIds = new Set();
    const queue = [];

    const enqueueHeaderId = (hmid) => {
      const cleaned = stripAngleBrackets(hmid);
      if (cleaned && !knownHeaderIds.has(cleaned) && knownHeaderIds.size < 150) {
        knownHeaderIds.add(cleaned);
        queue.push(cleaned);
      }
    };

    const registerMessage = async (rawMsg, reason) => {
      const formatted = formatMessage(rawMsg);
      if (!foundById.has(formatted.id)) {
        foundById.set(formatted.id, formatted);
        matchReasons.set(formatted.id, reason);
      }
      if (formatted.headerMessageId) {
        enqueueHeaderId(formatted.headerMessageId);
      }
      try {
        const hdrs = await messenger.messages.getHeaders(formatted.id);
        for (const hmid of extractHeaderMessageIds(hdrs)) {
          enqueueHeaderId(hmid);
        }
      } catch (_) {
        // Ignore header parse failures for partial/offline stubs
      }
    };

    await registerMessage(seed, "seed");

    // Pass 1: Backward/known RFC-5322 Message-ID / References / In-Reply-To traversal
    while (queue.length > 0) {
      const hmid = queue.shift();
      const res = await collectMessages(
        messenger.messages.query({ ...queryScope, headerMessageId: hmid }),
        20
      );
      for (const m of res.messages) {
        if (!foundById.has(m.id)) {
          const fullHeader = await messenger.messages.get(m.id);
          await registerMessage(fullHeader, "rfc5322-headers");
        }
      }
    }

    // Pass 2: Forward scan via normalized base subject to catch downstream replies
    const baseSubject = normalizeSubject(seed.subject);
    if (baseSubject.length >= 3) {
      const subjRes = await collectMessages(
        messenger.messages.query({ ...queryScope, subject: baseSubject }),
        200
      );

      const pendingCandidates = [];
      for (const cand of subjRes.messages) {
        if (foundById.has(cand.id)) continue;
        let candHeaderIds = new Set();
        if (cand.headerMessageId) candHeaderIds.add(stripAngleBrackets(cand.headerMessageId));
        try {
          const hdrs = await messenger.messages.getHeaders(cand.id);
          candHeaderIds = extractHeaderMessageIds(hdrs);
          if (cand.headerMessageId) candHeaderIds.add(stripAngleBrackets(cand.headerMessageId));
        } catch (_) {
          // Ignore header read failures
        }
        pendingCandidates.push({ cand, candHeaderIds });
      }

      // Iteratively link candidates whose References/In-Reply-To overlap knownHeaderIds
      let progressed = true;
      while (progressed) {
        progressed = false;
        for (const item of pendingCandidates) {
          if (foundById.has(item.cand.id)) continue;
          let overlaps = false;
          for (const hmid of item.candHeaderIds) {
            if (knownHeaderIds.has(hmid)) {
              overlaps = true;
              break;
            }
          }
          if (overlaps) {
            foundById.set(item.cand.id, item.cand);
            matchReasons.set(item.cand.id, "rfc5322-headers");
            for (const hmid of item.candHeaderIds) {
              knownHeaderIds.add(hmid);
            }
            progressed = true;
          }
        }
      }

      // Optionally include exact normalized subject matches when includeSubjectMatches !== false
      if (params.includeSubjectMatches !== false) {
        const targetLower = baseSubject.toLowerCase();
        for (const item of pendingCandidates) {
          if (foundById.has(item.cand.id)) continue;
          if (normalizeSubject(item.cand.subject).toLowerCase() === targetLower) {
            foundById.set(item.cand.id, item.cand);
            matchReasons.set(item.cand.id, "exact-base-subject");
          }
        }
      }
    }

    let messages = Array.from(foundById.values()).map((m) => ({
      ...m,
      threadMatchReason: matchReasons.get(m.id) || "unknown",
    }));

    if (!includeTrash) {
      messages = messages.filter(
        (m) => m.id === seed.id || !isTrashOrJunk(m)
      );
    }

    messages.sort((a, b) => {
      const ta = a.date ? new Date(a.date).getTime() : 0;
      const tb = b.date ? new Date(b.date).getTime() : 0;
      return ta - tb;
    });

    return {
      seedMessageId: seed.id,
      accountId: accountId || null,
      baseSubject,
      totalMessages: messages.length,
      messageIds: messages.map((m) => m.id),
      messages,
    };
  },

  async get_message(params) {
    if (params.messageId === undefined || params.messageId === null) {
      throw new Error("messageId is required.");
    }
    const id = Number(params.messageId);
    const maxBodyLength = Math.min(
      Math.max(Number(params.maxBodyLength) || 25000, 500),
      200000
    );

    const msg = await messenger.messages.get(id);
    const formatted = formatMessage(msg);

    let textBody = "";
    try {
      const parts = await messenger.messages.listInlineTextParts(id);
      const plainParts = parts.filter((p) =>
        String(p.contentType || "").toLowerCase().startsWith("text/plain")
      );
      if (plainParts.length > 0) {
        textBody = plainParts.map((p) => p.content || "").join("\n\n");
      } else {
        const htmlParts = parts.filter((p) =>
          String(p.contentType || "").toLowerCase().startsWith("text/html")
        );
        if (htmlParts.length > 0) {
          const converted = [];
          for (const hp of htmlParts) {
            converted.push(
              await messenger.messengerUtilities.convertToPlainText(
                hp.content || ""
              )
            );
          }
          textBody = converted.join("\n\n");
        }
      }
    } catch (err) {
      textBody = `[Unable to extract inline text parts: ${err?.message || err}]`;
    }

    let bodyTruncated = false;
    if (textBody.length > maxBodyLength) {
      textBody = textBody.slice(0, maxBodyLength);
      bodyTruncated = true;
    }

    let attachments = [];
    try {
      const rawAtt = await messenger.messages.listAttachments(id);
      attachments = rawAtt.map((a) => ({
        name: a.name,
        partName: a.partName,
        contentType: a.contentType,
        size: a.size,
        contentDisposition: a.contentDisposition || null,
      }));
    } catch (_) {
      attachments = [];
    }

    let selectedHeaders = {};
    try {
      const hdrs = await messenger.messages.getHeaders(id);
      for (const k of [
        "message-id",
        "in-reply-to",
        "references",
        "reply-to",
        "delivered-to",
      ]) {
        if (hdrs[k]) selectedHeaders[k] = hdrs[k];
      }
    } catch (_) {
      selectedHeaders = {};
    }

    return {
      ...formatted,
      headers: selectedHeaders,
      body: textBody,
      bodyTruncated,
      attachments,
    };
  },

  async get_headers(params) {
    const ids = Array.isArray(params.messageIds)
      ? params.messageIds.map(Number)
      : [Number(params.messageId)];
    const keys =
      Array.isArray(params.keys) && params.keys.length > 0
        ? params.keys.map((k) => String(k).toLowerCase())
        : null;
    const headers = {};
    for (const id of ids) {
      try {
        const h = await messenger.messages.getHeaders(id);
        if (keys) {
          const sel = {};
          for (const k of keys) {
            if (h[k]) sel[k] = h[k];
          }
          headers[id] = sel;
        } else {
          headers[id] = h;
        }
      } catch (err) {
        headers[id] = { error: err?.message || String(err) };
      }
    }
    return { headers };
  },

  async get_message_snippets(params) {
    const ids = Array.isArray(params.messageIds) ? params.messageIds.map(Number) : [];
    const maxBodyLength = Math.min(Math.max(Number(params.maxBodyLength) || 1200, 200), 20000);
    const out = [];
    for (const id of ids) {
      try {
        const m = await ACTIONS.get_message({ messageId: id, maxBodyLength });
        out.push({
          id: m.id,
          subject: m.subject,
          author: m.author,
          date: m.date,
          folder: m.folder?.path || null,
          headers: m.headers,
          attachments: m.attachments.map((a) => `${a.name} (${a.contentType})`),
          body: m.body.replace(/\s+/g, " ").trim(),
        });
      } catch (err) {
        out.push({ id, error: err?.message || String(err) });
      }
    }
    return { messages: out };
  },

  async move_messages(params) {
    if (!Array.isArray(params.messageIds) || params.messageIds.length === 0) {
      throw new Error("messageIds must be a non-empty array of message IDs.");
    }
    if (!params.destinationFolderId) {
      throw new Error("destinationFolderId is required.");
    }
    const ids = params.messageIds.map(Number);
    const destId = String(params.destinationFolderId);
    const copyOnly = Boolean(params.copyOnly);

    const beforeSummary = [];
    for (const id of ids) {
      try {
        const m = await messenger.messages.get(id);
        beforeSummary.push({
          id: m.id,
          subject: m.subject,
          fromFolder: m.folder
            ? { id: m.folder.id, name: m.folder.name, path: m.folder.path }
            : null,
        });
      } catch (_) {
        beforeSummary.push({ id, subject: null, fromFolder: null });
      }
    }

    if (copyOnly) {
      await messenger.messages.copy(ids, destId, { isUserAction: true });
    } else {
      await messenger.messages.move(ids, destId, { isUserAction: true });
    }

    return {
      operation: copyOnly ? "copied" : "moved",
      count: ids.length,
      destinationFolderId: destId,
      undoSupportedInThunderbird: true,
      messages: beforeSummary,
    };
  },

  async archive_messages(params) {
    if (!Array.isArray(params.messageIds) || params.messageIds.length === 0) {
      throw new Error("messageIds must be a non-empty array.");
    }
    const ids = params.messageIds.map(Number);
    await messenger.messages.archive(ids);
    return { operation: "archived", count: ids.length, messageIds: ids };
  },

  async update_messages(params) {
    if (!Array.isArray(params.messageIds) || params.messageIds.length === 0) {
      throw new Error("messageIds must be a non-empty array.");
    }
    const props = {};
    for (const key of ["read", "flagged", "junk"]) {
      if (typeof params[key] === "boolean") {
        props[key] = params[key];
      }
    }
    if (Array.isArray(params.tags)) {
      props.tags = params.tags.map(String);
    }
    if (Object.keys(props).length === 0) {
      throw new Error(
        "Provide at least one property to update: read, flagged, junk, or tags."
      );
    }

    const ids = params.messageIds.map(Number);
    for (const id of ids) {
      await messenger.messages.update(id, props);
    }
    return { updatedCount: ids.length, updatedProperties: props };
  },

  async open_compose(params) {
    const mode = params.mode || "new";
    const details = {};
    if (params.to) details.to = Array.isArray(params.to) ? params.to : [params.to];
    if (params.cc) details.cc = Array.isArray(params.cc) ? params.cc : [params.cc];
    if (params.bcc) details.bcc = Array.isArray(params.bcc) ? params.bcc : [params.bcc];
    if (params.subject !== undefined) details.subject = String(params.subject);
    if (params.identityId) details.identityId = String(params.identityId);

    if (params.plainTextBody !== undefined) {
      details.isPlainText = true;
      details.plainTextBody = String(params.plainTextBody);
    } else if (params.htmlBody !== undefined) {
      details.isPlainText = false;
      details.body = String(params.htmlBody);
    }

    let tab;
    if (mode === "reply") {
      if (params.messageId === undefined) throw new Error("messageId required for reply");
      tab = await messenger.compose.beginReply(
        Number(params.messageId),
        "replyToSender",
        details
      );
    } else if (mode === "replyAll") {
      if (params.messageId === undefined) throw new Error("messageId required for replyAll");
      tab = await messenger.compose.beginReply(
        Number(params.messageId),
        "replyToAll",
        details
      );
    } else if (mode === "forward") {
      if (params.messageId === undefined) throw new Error("messageId required for forward");
      tab = await messenger.compose.beginForward(
        Number(params.messageId),
        "forwardInline",
        details
      );
    } else {
      tab = await messenger.compose.beginNew(
        params.messageId !== undefined ? Number(params.messageId) : undefined,
        details
      );
    }

    let savedAsDraft = false;
    if (params.saveAsDraft && tab?.id !== undefined) {
      await messenger.compose.saveMessage(tab.id, { mode: "draft" });
      savedAsDraft = true;
    }

    return {
      composeTabId: tab?.id ?? null,
      windowId: tab?.windowId ?? null,
      mode,
      savedAsDraft,
    };
  },
};

function scheduleReconnect() {
  if (reconnectTimer !== null) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectBridge();
  }, RECONNECT_DELAY_MS);
}

function stopKeepalive() {
  if (keepaliveTimer !== null) {
    clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }
}

function connectBridge() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  try {
    ws = new WebSocket(BRIDGE_CONFIG.wsUrl);
  } catch (err) {
    console.warn("[Thunderbird MCP Bridge] WebSocket init error:", err);
    scheduleReconnect();
    return;
  }

  ws.addEventListener("open", () => {
    ws.send(
      JSON.stringify({
        type: "auth",
        token: BRIDGE_CONFIG.token,
        extensionId: messenger.runtime.id,
        version: messenger.runtime.getManifest().version,
      })
    );
    stopKeepalive();
    keepaliveTimer = setInterval(() => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "heartbeat", ts: Date.now() }));
      }
    }, KEEPALIVE_INTERVAL_MS);
  });

  ws.addEventListener("message", async (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch (_) {
      return;
    }

    if (!msg || msg.type !== "request" || !msg.id) return;

    const handler = ACTIONS[msg.action];
    if (!handler) {
      ws.send(
        JSON.stringify({
          type: "response",
          id: msg.id,
          ok: false,
          error: `Unknown action: ${msg.action}`,
        })
      );
      return;
    }

    try {
      const result = await handler(msg.params || {});
      ws.send(
        JSON.stringify({
          type: "response",
          id: msg.id,
          ok: true,
          result,
        })
      );
    } catch (err) {
      ws.send(
        JSON.stringify({
          type: "response",
          id: msg.id,
          ok: false,
          error: err?.message || String(err),
        })
      );
    }
  });

  ws.addEventListener("close", () => {
    stopKeepalive();
    ws = null;
    scheduleReconnect();
  });

  ws.addEventListener("error", () => {
    // close handler triggers reconnect
  });
}

connectBridge();
