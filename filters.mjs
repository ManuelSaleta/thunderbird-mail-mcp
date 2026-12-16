import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_TB_ROOT = path.join(
  os.homedir(),
  ".var/app/net.thunderbird.Thunderbird/.thunderbird"
);

export function findProfileDir(tbRoot = DEFAULT_TB_ROOT) {
  const profilesIni = path.join(tbRoot, "profiles.ini");
  if (fs.existsSync(profilesIni)) {
    const raw = fs.readFileSync(profilesIni, "utf8");
    const blocks = raw.split(/\r?\n(?=\[)/);
    // Prefer Install* Default=..., then Profile with Default=1
    for (const block of blocks) {
      if (block.startsWith("[Install")) {
        const m = block.match(/^Default=(.+)$/m);
        if (m) {
          const candidate = path.join(tbRoot, m[1].trim());
          if (fs.existsSync(path.join(candidate, "prefs.js"))) return candidate;
        }
      }
    }
    for (const block of blocks) {
      if (block.startsWith("[Profile")) {
        const p = block.match(/^Path=(.+)$/m);
        if (p) {
          const candidate = path.join(tbRoot, p[1].trim());
          if (fs.existsSync(path.join(candidate, "prefs.js"))) return candidate;
        }
      }
    }
  }
  // Fallback scan
  for (const entry of fs.readdirSync(tbRoot, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const candidate = path.join(tbRoot, entry.name);
      if (fs.existsSync(path.join(candidate, "prefs.js"))) return candidate;
    }
  }
  throw new Error(`Could not locate Thunderbird profile directory under ${tbRoot}`);
}

export function discoverMailServers(profileDir = findProfileDir()) {
  const prefsRaw = fs.readFileSync(path.join(profileDir, "prefs.js"), "utf8");
  const servers = new Map();

  const prefRe =
    /user_pref\("mail\.server\.(server\d+)\.(hostname|userName|type|directory-rel)",\s*"([^"]*)"\);/g;
  let match;
  while ((match = prefRe.exec(prefsRaw)) !== null) {
    const [, srvId, key, val] = match;
    if (!servers.has(srvId)) servers.set(srvId, { id: srvId });
    servers.get(srvId)[key] = val;
  }

  const out = [];
  for (const srv of servers.values()) {
    if (!srv.hostname || !srv.type) continue;
    let dirPath;
    if (srv["directory-rel"] && srv["directory-rel"].startsWith("[ProfD]")) {
      dirPath = path.join(
        profileDir,
        srv["directory-rel"].slice("[ProfD]".length)
      );
    } else if (srv.type === "imap") {
      dirPath = path.join(profileDir, "ImapMail", srv.hostname);
    } else {
      dirPath = path.join(profileDir, "Mail", srv.hostname);
    }

    const filterFile = path.join(dirPath, "msgFilterRules.dat");
    let baseUri;
    if (srv.type === "imap") {
      const encUser = encodeURIComponent(srv.userName || "");
      baseUri = `imap://${encUser}@${srv.hostname}`;
    } else {
      const encUser = encodeURIComponent(srv.userName || "nobody");
      const encHost = encodeURIComponent(srv.hostname);
      baseUri = `mailbox://${encUser}@${encHost}`;
    }

    out.push({
      serverId: srv.id,
      type: srv.type,
      hostname: srv.hostname,
      userName: srv.userName || "",
      filterFile,
      baseUri,
    });
  }
  return out;
}

function unescapeDatValue(v) {
  return v.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
}

function escapeDatValue(v) {
  return String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function parseFilterRulesDat(content) {
  const lines = content.split(/\r?\n/);
  let version = "9";
  let logging = "yes";
  const rules = [];
  let current = null;

  const kvRe = /^([A-Za-z]+)="((?:\\.|[^"\\])*)"$/;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(kvRe);
    if (!m) continue;
    const key = m[1];
    const val = unescapeDatValue(m[2]);

    if (key === "version") {
      version = val;
    } else if (key === "logging") {
      logging = val;
    } else if (key === "name") {
      current = {
        name: val,
        enabled: "yes",
        type: "17",
        actions: [],
        condition: "ALL",
      };
      rules.push(current);
    } else if (current) {
      if (key === "enabled") {
        current.enabled = val;
      } else if (key === "type") {
        current.type = val;
      } else if (key === "action") {
        current.actions.push({ action: val });
      } else if (key === "actionValue") {
        if (current.actions.length > 0) {
          current.actions[current.actions.length - 1].actionValue = val;
        }
      } else if (key === "condition") {
        current.condition = val;
      }
    }
  }

  return { version, logging, rules };
}

export function serializeFilterRulesDat({ version = "9", logging = "yes", rules = [] }) {
  const out = [
    `version="${escapeDatValue(version)}"`,
    `logging="${escapeDatValue(logging)}"`,
  ];
  for (const r of rules) {
    out.push(`name="${escapeDatValue(r.name)}"`);
    out.push(`enabled="${escapeDatValue(r.enabled ?? "yes")}"`);
    out.push(`type="${escapeDatValue(r.type ?? "273")}"`);
    for (const act of r.actions || []) {
      out.push(`action="${escapeDatValue(act.action)}"`);
      if (act.actionValue !== undefined && act.actionValue !== null) {
        out.push(`actionValue="${escapeDatValue(act.actionValue)}"`);
      }
    }
    out.push(`condition="${escapeDatValue(r.condition || "ALL")}"`);
  }
  return out.join("\n") + "\n";
}

export function buildConditionString(matchMode = "all", conditions = []) {
  if (!Array.isArray(conditions) || conditions.length === 0) {
    throw new Error("At least one condition is required.");
  }
  const opWord = String(matchMode).toLowerCase() === "any" ? "OR" : "AND";
  const validFields = new Set([
    "from",
    "to",
    "cc",
    "to or cc",
    "subject",
    "body",
    "date",
    "age in days",
    "size",
  ]);
  const validOps = new Set([
    "contains",
    "doesn't contain",
    "is",
    "isn't",
    "begins with",
    "ends with",
  ]);

  const clauses = conditions.map((c) => {
    const field = String(c.field || "").toLowerCase().trim();
    const op = String(c.op || "contains").toLowerCase().trim();
    const rawVal = String(c.value ?? "").trim();
    if (!validFields.has(field)) {
      throw new Error(
        `Invalid condition field '${field}'. Supported: ${Array.from(validFields).join(", ")}`
      );
    }
    if (!validOps.has(op)) {
      throw new Error(
        `Invalid condition op '${op}'. Supported: ${Array.from(validOps).join(", ")}`
      );
    }
    if (!rawVal) {
      throw new Error("Condition value must be non-empty.");
    }
    // Quote value if it contains spaces, commas, or parentheses
    const needsQuotes = /[\s,()"]/.test(rawVal);
    const formattedVal = needsQuotes
      ? `"${rawVal.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
      : rawVal;
    return `${opWord} (${field},${op},${formattedVal})`;
  });

  return clauses.join(" ");
}

export function resolveServer(accountEmailOrHost, profileDir = findProfileDir()) {
  const servers = discoverMailServers(profileDir);
  const needle = String(accountEmailOrHost || "").toLowerCase().trim();
  if (!needle) return servers;
  const matched = servers.find(
    (s) =>
      s.userName.toLowerCase() === needle ||
      s.hostname.toLowerCase() === needle
  );
  if (!matched) {
    throw new Error(
      `Account '${accountEmailOrHost}' not found. Available: ${servers
        .map((s) => s.userName || s.hostname)
        .join(", ")}`
    );
  }
  return matched;
}
