# Tachiko Social hub

Use Node.js 24.24.0 or a newer Node 24 release, and pnpm. The exact development pin is in `app/.node-version`. Install dependencies from the repository root.

```sh
pnpm -C app install --frozen-lockfile
```

The hub stores `config.json` and `hub.sqlite` under
`~/Library/Application Support/tachiko-social/`. Set `TACHIKO_SOCIAL_HOME` to
use a different directory. Create `config.json` there to override the defaults.

```json
{
  "port": 3419,
  "pollSeconds": 10,
  "axbridge": "/absolute/path/to/axbridge",
  "drafter": { "backend": "claude", "model": "sonnet" },
  "mcpApprovers": []
}
```

Without an override, the hub finds `axbridge` on `PATH`. Claude uses the
existing Claude Code login. Set `drafter` to
`{"backend":"codex","model":"gpt-5.4"}` to use the Codex CLI, or to
`{"backend":"ollama","model":"your-installed-model","url":"http://127.0.0.1:11434"}`
to use an installed Ollama model. Restart the hub after editing the config.

```sh
pnpm -C app start
curl http://127.0.0.1:3419/health
```

To keep the hub running after login, install it as a LaunchAgent. The agent
restarts the hub if it exits and logs to `~/Library/Logs/tachiko-social-hub.log`.
The plist records the physical Node executable. After upgrading Node, select it in your shell and rerun `install`; changing a version-manager alias alone does not update the existing LaunchAgent.

```sh
app/scripts/launchagent.sh install
app/scripts/launchagent.sh uninstall
```

Grant the permissions to the `axbridge` binary itself, as described in
`connectors/macos-ax/README.md`. A launchd job has no terminal permissions
to borrow.

The hub requires an `axbridge` build with the `notifications` command and
permission to read the macOS Notification Center database. The first poll
starts at the current time. Later polls resume from the last stored delivery
time and draft replies to new LINE and Discord chat notifications by default.
Polling Notification Center leaves both apps in their current state. Discord
notifications without a channel ID are outside the chat inbox.

Automatic thread loads are limited to LINE `auto` contacts with `auto_draft`
enabled. Loading a thread opens LINE and can send a read receipt. The hub
sends immediately for LINE `auto` contacts. Discord defaults to `suggest`.
Copy a Discord draft to send it manually.

## Web inbox

With the hub running, open `http://127.0.0.1:3419/` to review drafts, edit and
approve or reject them, retry failed drafts with **重試**, and change contact
modes. The static files are in `app/web/` and use only the HTTP API below.

## HTTP API

Use `http://127.0.0.1:<port>`. Use the chat `id` returned by `GET /chats`
in paths and query parameters, and URL-encode it. IDs use `line:<title>`
or `discord:<channelId>`. Use
`Content-Type: application/json` for JSON request bodies.

| Method and path | Request or result |
| --- | --- |
| `GET /health` | API liveness |
| `GET /chats` | Chats with id, display name, platform, mode and pending draft count |
| `GET /chats/:chatId/messages` | Stored thread, optionally limited by `?limit=N` |
| `POST /chats/:chatId/load-thread` | Open LINE, store and return the thread |
| `GET /messages/search?q=…` | Search stored messages, optionally with `chat` and `limit` |
| `GET /chats/:chatId/contact` | Mode, auto-draft setting and style profile |
| `PATCH /chats/:chatId/contact` | Update any of `mode`, `auto_draft`, `profile` |
| `GET /drafts` | Latest draft revisions, optionally with `?chat=…` |
| `POST /chats/:chatId/drafts` | Generate a reply from the stored thread |
| `POST /drafts/:id/regenerate` | Retry a failed draft or regenerate a pending draft using `{"revision":1}` |
| `PATCH /drafts/:id` | Edit with `{"revision":1,"text":"New reply"}` |
| `POST /drafts/:id/approve` | Approve and send with `{"revision":1}` |
| `POST /drafts/:id/reject` | Reject with `{"revision":1}` |

Failed drafts include a `reason`. A successful retry creates a pending
revision. An approval or edit requires the current pending revision. If LINE's send
outcome is uncertain, the revision remains `approved`. Check the conversation
in LINE before attempting another send. The audit table records send attempts
and mode changes without message bodies.

## MCP

Start the hub first. From the repository root, register the stdio entry with
Claude Code.

```sh
claude mcp add --transport stdio tachiko-social -- pnpm -C "$PWD/app" mcp
```

Use the `id` from `list_chats` for MCP tools that take a `chat` argument.
`regenerate_draft` takes the current draft `id` and `revision` from `list_drafts`.
A LINE `confirm` contact's MCP send creates a pending
draft. To allow a specific local MCP registration to approve sends, add a
label to `mcpApprovers` and pass the same label in its launch environment, for
example `claude mcp add --transport stdio tachiko-social --env TACHIKO_SOCIAL_MCP_CLIENT=reviewer -- pnpm -C "$PWD/app" mcp`.
Also pass `TACHIKO_SOCIAL_HOME` in the launch environment if you changed it.
The loopback API trusts local processes. MCP tool arguments cannot select an
approver label.
