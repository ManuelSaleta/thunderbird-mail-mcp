# Thunderbird MCP Bridge (`thunderbird-mcp`)

Zero-dependency local bridge connecting **Antigravity (`agy`)** via MCP (`stdio`) to a running **Thunderbird** instance (including Flatpak `net.thunderbird.Thunderbird`) using Thunderbird's official MailExtension APIs over an authenticated localhost WebSocket.

## Architecture

```
Antigravity (MCP Client)
   │  stdio (JSON-RPC 2.0)
   ▼
mcp-server.mjs
   │  HTTP RPC (127.0.0.1:45871, Bearer token, browser Origin blocked)
   ▼
bridge-daemon.mjs (systemd --user service + auto-spawn fallback)
   │  WebSocket (ws://127.0.0.1:45871/ws, moz-extension:// Origin + token auth)
   ▼
Thunderbird MailExtension Add-on (thunderbird-mcp-bridge.xpi)
```

- **Multi-session safe**: Multiple Antigravity sessions share the single `bridge-daemon.mjs` WebSocket connection without port collisions.
- **Safety guardrails**: Deliberately omits `compose.send`, `messages.send`, and `messagesDelete` permissions—cannot silently send emails or permanently delete messages. All folder moves set `{ isUserAction: true }` so `Ctrl+Z` (Undo) works directly inside Thunderbird.

## Setup

1. **Build the `.xpi` package** (generates `config.json` with a `0600` random 256-bit token if missing):
   ```bash
   node build.mjs
   ```
   Outputs:
   - `dist/thunderbird-mcp-bridge.xpi`
   - `~/Downloads/thunderbird-mcp-bridge.xpi` (directly accessible inside the Thunderbird Flatpak sandbox)

2. **Install the add-on in Thunderbird**:
   - Open Thunderbird → **Tools → Add-ons and Themes** (`Ctrl+Shift+A`)
   - Click the **⚙️ (gear icon)** → **Install Add-on From File...**
   - Select `~/Downloads/thunderbird-mcp-bridge.xpi` and click **Add**.

3. **Bridge Daemon (`systemd --user`)**:
   ```bash
   systemctl --user status thunderbird-mcp-bridge.service
   ```
   (`mcp-server.mjs` also auto-starts the daemon if it isn't running.)

4. **Run End-to-End Tests**:
   ```bash
   node test.mjs
   ```

## Exposed MCP Tools

| Tool | Description |
| --- | --- |
| `get_status` | Check daemon, Thunderbird process, and add-on WebSocket connection (optionally launch Thunderbird) |
| `list_accounts_and_folders` | List accounts, identities, and folder trees (with optional `folderNameFilter`) |
| `create_folder` | Create a new mail folder |
| `list_tags` | List Thunderbird tag keys, names, and colors |
| `search_messages` | Query messages by subject, author, recipients, body, fullText, Message-ID, folder, date, flags, or tag |
| `get_thread` | Expand an entire email chain/conversation forward & backward across folders via RFC-5322 headers + subject |
| `get_message` | Read full plain-text body, headers, and attachment metadata |
| `move_messages` | Move (or copy) messages/threads to a target folder with Undo support and IMAP sync |
| `archive_messages` | Archive messages via Thunderbird's archive settings |
| `update_messages` | Mark read/unread, star/unstar, mark junk, or update tags |
| `open_compose` | Open a pre-filled compose/reply/forward window (or save as draft) for user review |
