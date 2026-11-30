# Local setup notes

Machine-specific notes for this checkout. The upstream `README.md` describes the
vanilla flow; this file records what had to change to make it work here, and what
survives a restart or crash.

Last updated: 2026-11-29

## Branch

Work is on `local/patched` (upstream `main` + local commits). It is pushed to
`fork` = `maugomez77/whatsapp-mcp` (a fork of upstream), so a disk loss no longer
loses the patches. `origin` stays `lharries/whatsapp-mcp` (read-only for us).

| Commit | Why |
| --- | --- |
| PR #381 (cherry-picked) | whatsmeow bump + context-API migration. Without it pairing and connecting fail with `Client outdated (405)` (upstream issue #94). |
| PR #361 (cherry-picked) | Media downloads returned 403 for everything: the bridge stripped the signed query string from the CDN URL. |
| `chore(bridge): bump whatsmeow...` | whatsmeow moved to the 2026-11-27 build (newer than the verified 2026-10-17 one). |
| `harden(bridge): ...` | REST API bound to loopback, message text removed from logs, `umask 077`, `store/` at 0700. |
| `chore(bridge): allow 5 minutes for initial pairing` | QR window was 3 minutes. |
| `chore(server): migrate to MCP 2.x` | OpenCode 2.4 negotiates the `2026-07-28` MCP era with `server/discover`; the pinned SDK 1.6.0 crashed on that request (transport error, then a flaky fallback) and 2.x validates tool output schemas, so results are now converted to plain JSON. |
| `fix(server): make tool output schemas match real results` | 2.x also rejected `list_chats(include_last_message=false)` (empty result) and `get_last_interaction` for contacts without messages (`None` under a `str` annotation). |
| `fix(server): report input errors as tool errors` | Unknown message IDs and bad date filters raised `ValueError`, so 2.x logged an "unexpected exception" with a full traceback. They now return clean `isError` results. |
| `fix(bridge): index messages sent through the REST API` | API sends were delivered but never stored, unlike messages sent from the phone, so they were missing from `list_messages` and their media could not be re-downloaded. |

## Versions

- Go 1.27.4 (darwin/arm64)
- `go.mau.fi/whatsmeow` v0.0.0-20261127144454-3fe87b230cba
- `github.com/mattn/go-sqlite3` v1.14.53
- Python 3.11.14, `mcp[cli]` 2.3.0 (protocol era `2026-07-28`)

## Run / stop

The bridge runs as a LaunchAgent (`com.maugomez.whatsapp-bridge`), started at
login and restarted 15 s after a non-zero exit (crash, logout, failed connect).
It runs the compiled binary, not `go run`.

```bash
# status / logs
launchctl print gui/$(id -u)/com.maugomez.whatsapp-bridge | grep -E "state|pid|last exit"
tail -f ~/Library/Logs/whatsapp-bridge.log

# stop / start (survives until changed; bootout disables auto-start too)
launchctl bootout   gui/$(id -u)/com.maugomez.whatsapp-bridge
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.maugomez.whatsapp-bridge.plist

# restart after rebuilding the binary
launchctl kickstart -k gui/$(id -u)/com.maugomez.whatsapp-bridge
```

Plist: `~/Library/LaunchAgents/com.maugomez.whatsapp-bridge.plist`
A copy is versioned in this repo at `launchd/com.maugomez.whatsapp-bridge.plist`,
so it can be restored after a fresh clone:

```bash
cp launchd/com.maugomez.whatsapp-bridge.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.maugomez.whatsapp-bridge.plist
```

After changing Go code, rebuild before restarting:

```bash
cd ~/dev/whatsapp-mcp/whatsapp-bridge
go build -o bin/whatsapp-bridge .
launchctl kickstart -k gui/$(id -u)/com.maugomez.whatsapp-bridge
```

Manual foreground run (for debugging; stop the agent first or the port and the
SQLite session will collide):

```bash
cd ~/dev/whatsapp-mcp/whatsapp-bridge
launchctl bootout gui/$(id -u)/com.maugomez.whatsapp-bridge
go run .
```

Ready when the log shows:

```
✓ Connected to WhatsApp! Type 'help' for commands.
Starting REST API server on 127.0.0.1:8080...
```

## What survives what

| Item | Bridge crash | Reboot | Disk loss / fresh clone |
| --- | --- | --- | --- |
| WhatsApp session (`store/whatsapp.db`) | yes | yes | no — re-scan QR |
| Message history (`store/messages.db`) | yes | yes | no |
| Local commits (`local/patched`) | yes | yes | no — only if pushed |
| MCP config (`~/.config/opencode/opencode.json`) | yes | yes | no — outside the repo |
| Auto-start (LaunchAgent plist) | yes | yes | no — outside the repo |

Both DBs are gitignored and never committed. `whatsapp-bridge/store/` is
gitignored too, so WAL/journal sidecars cannot be committed by accident.

While the bridge is down, sent/received messages are not indexed; they are
fetched again on reconnect, but a long outage can leave gaps. History sync only
runs at pairing time.

Messages sent through the REST API are indexed too: the bridge stores them with
the server-returned ID and timestamp, so they appear in `list_messages` right
away and media sent this way can be fetched again with `download_media`.

## Re-pairing

The session lives in `store/whatsapp.db` and is reused on every start, so a
normal restart needs no QR scan. WhatsApp expires linked devices after ~20 days
and protocol changes can invalidate old clients.

If the log says `Client outdated (405)` or the session is rejected:

1. Stop the bridge.
2. `mv store/whatsapp.db store/whatsapp.db.bak` (keep message history).
3. Start the bridge; a QR code is printed in the terminal (5-minute window).
4. WhatsApp → Settings → Linked Devices → Link a Device.

Phone-number pairing is **not** implemented in this code; QR only.

## Security posture

- REST API listens on `127.0.0.1:8080` only and has **no authentication**. Any
  process running as this user can send messages. Do not expose it (no ngrok,
  no port forwarding) without putting a token in front.
- The DBs hold session keys and full message history in plaintext. They are
  `0600` and the directory is `0700`, but they are still included in Time
  Machine and other backups unless that path is excluded.
- Message text is no longer written to the bridge log.
- Treat this as the "lethal trifecta": private data + untrusted input (messages)
  + the ability to send. Keep sends manual and low-volume; bulk or automated
  sending can get the number banned.

## Public Grok connector

`https://whatsapp.maugomez77.com/mcp` — a custom connector at
[grok.com/connectors](https://grok.com/connectors), OAuth 2.1 protected.

It is a **separate process** from the local stdio server. It never talks to the
bridge API for reads: `whatsapp.py` opens `messages.db` read-only when
`WHATSAPP_DB_READONLY=1` (set only by the connector's launchd agent).

```
grok.com ──HTTPS──► whatsapp.maugomez77.com (Cloudflare, zone rate limit)
                         │ cloudflared tunnel "whatsapp-mcp"
                         ▼
                   OAuth proxy 127.0.0.1:8777   (discovery, PKCE, tokens, consent)
                         ▼
                   MCP server 127.0.0.1:8776    (http_server.py)
                         ▼
                   store/messages.db  (mode=ro)
```

Ports `8776`/`8777` and tunnel `whatsapp-mcp` are dedicated to this; the
DeepSeek connector keeps `3001`/`3002` and its own tunnel. Both share the
zone-wide Cloudflare rate-limit rule, which already matches `/mcp`.

### What it exposes

Eight read tools, clamped to `HISTORY_DAYS=90`: `search_contacts`,
`list_messages`, `list_chats`, `get_chat`, `get_direct_chat_by_contact`,
`get_contact_chats`, `get_last_interaction`, `get_message_context`.

Plus `send_message`, which is **off by default and cannot be enabled remotely**:

| File | Effect |
| --- | --- |
| `~/.whatsapp-mcp/send-allowlist.txt` | Recipients (`14155550123` or `…@g.us`). Empty/missing = every send denied. |
| `~/.whatsapp-mcp/send-enabled` | Must exist. Delete it to freeze all sending instantly. |

Hard limits: 10 sends/hour, 50/day, identical message to the same recipient
rejected within 60s. Every send is audited (recipient, length, SHA-256 — never
the text) in `~/Library/Logs/whatsapp-mcp-connector.log`.

`send_file`, `send_audio_message` and `download_media` are **not exposed**: they
take an absolute path, so a remote caller could exfiltrate any readable file.

### Ops

```bash
cd whatsapp-mcp-server/deploy
./status.sh          # agents, ports, public code, send gate, DeepSeek health
./start.sh           # create tunnel + install/start agents, verify 200
./stop.sh            # stop all three agents
```

Logs: `~/Library/Logs/whatsapp-connector-{http,proxy,tunnel}.log`.

Secrets live in `deploy/.tunnel.env` (0600, gitignored):
`TUNNEL_BEARER_TOKEN` is both the break-glass Bearer token and the OAuth consent
password; `OAUTH_SIGNING_SECRET` signs access tokens. Rotate by editing the file
and running `./start.sh` again — Grok will need to re-authorize.

### Adding the connector

1. grok.com/connectors → New Connector → Custom.
2. URL `https://whatsapp.maugomez77.com/mcp`.
3. Grok registers itself and opens the consent page; enter
   `TUNNEL_BEARER_TOKEN` from `.tunnel.env` and approve.

### Kill switch

```bash
cd whatsapp-mcp-server/deploy && ./stop.sh
```

Or just `rm ~/.whatsapp-mcp/send-enabled` to keep reads and stop all sending.

## OpenCode MCP entry

In `~/.config/opencode/opencode.json`:

```json
"whatsapp": {
  "type": "local",
  "command": [
    "/opt/homebrew/bin/uv",
    "--directory",
    "/Users/mauriciogomez/dev/whatsapp-mcp/whatsapp-mcp-server",
    "run",
    "main.py"
  ],
  "enabled": true
}
```

Read-only tools work with just the SQLite file; `send_message`, `send_file`,
`send_audio_message` and `download_media` need the bridge running.

If the `whatsapp` tools are missing from a session, run `opencode mcp list` and
check `~/.local/share/opencode/log/opencode.log` for `server=whatsapp`:

- `MCP server process exited with code 1` → the Python SDK no longer matches the
  client protocol; upgrade `mcp[cli]` and reload with `/reload`.
- `failed` with an error older than the last fix → OpenCode keeps the failed
  connection cached until it is reconnected. Use `/mcps` in the TUI, or:

  ```bash
  DIR=/Users/mauriciogomez/dev/whatsapp-mcp/whatsapp-bridge
  opencode api post "/api/experimental/mcp/whatsapp/connect?location%5Bdirectory%5D=$DIR" --data '{}'
  ```

  A full app restart is not needed on 2.4; `opencode api post /api/location/reload`
  rebuilds every location after code or config changes.
- Tools present but every call errors → check the bridge is listening
  (`lsof -nP -iTCP:8080 -sTCP:LISTEN`) and the bridge log. The bridge exposes
  only `/api/send` and `/api/download`; there is no `/api/status` route.

To test the server without OpenCode, drive it as a stdio client. `Client` takes
`StdioServerParameters`, not a `(read, write)` tuple:

```python
from mcp.client import Client
from mcp.client.stdio import StdioServerParameters

params = StdioServerParameters(
    command="/opt/homebrew/bin/uv",
    args=["--directory",
          "/Users/mauriciogomez/dev/whatsapp-mcp/whatsapp-mcp-server",
          "run", "main.py"],
)
async with Client(params, mode="auto") as client:  # list_tools(), call_tool()
    print(client.protocol_version)
```

## Updating upstream

```bash
git fetch origin
git rebase origin/main     # local patches may conflict
```

If `405` comes back after an update, check upstream issue #382 (tracking thread
for working whatsmeow versions) and bump whatsmeow before re-pairing.
