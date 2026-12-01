# Tachiko Social hub

Use Node 24 and pnpm. Install dependencies from the repository root.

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

The first successful poll establishes a baseline. Later polls cache incoming
previews and draft replies by default. Automatic thread loads are limited to
`auto` contacts with `auto_draft` enabled. Any explicit load opens LINE and
can send a read receipt. The hub sends immediately in `auto` mode.

## Web inbox

With the hub running, open `http://127.0.0.1:3419/` to review drafts, edit and
approve or reject them, and change contact modes. The static files are in
`app/web/` and use only the HTTP API below.

## HTTP API

Use `http://127.0.0.1:<port>`. URL-encode chat names, and use
`Content-Type: application/json` for JSON request bodies.

| Method and path | Request or result |
| --- | --- |
| `GET /health` | API liveness |
| `GET /chats` | Chats with mode and pending draft count |
| `GET /chats/:chat/messages` | Stored thread, optionally limited by `?limit=N` |
| `POST /chats/:chat/load-thread` | Open LINE, store and return the thread |
| `GET /messages/search?q=…` | Search stored messages, optionally with `chat` and `limit` |
| `GET /chats/:chat/contact` | Mode, auto-draft setting and style profile |
| `PATCH /chats/:chat/contact` | Update any of `mode`, `auto_draft`, `profile` |
| `GET /drafts` | Latest draft revisions, optionally with `?chat=…` |
| `POST /chats/:chat/drafts` | Generate a reply from the stored thread |
| `POST /drafts/:id/regenerate` | Generate a new revision using `{"revision":1}` |
| `PATCH /drafts/:id` | Edit with `{"revision":1,"text":"New reply"}` |
| `POST /drafts/:id/approve` | Approve and send with `{"revision":1}` |
| `POST /drafts/:id/reject` | Reject with `{"revision":1}` |

An approval or edit requires the current pending revision. If LINE's send
outcome is uncertain, the revision remains `approved`. Check the conversation
in LINE before attempting another send. The audit table records send attempts
and mode changes without message bodies.

## MCP

Start the hub first. From the repository root, register the stdio entry with
Claude Code.

```sh
claude mcp add --transport stdio tachiko-social -- pnpm -C "$PWD/app" mcp
```

MCP reads the stored thread. A `confirm` contact's MCP send creates a pending
draft. To allow a specific local MCP registration to approve sends, add a
label to `mcpApprovers` and pass the same label in its launch environment, for
example `claude mcp add --transport stdio tachiko-social --env TACHIKO_SOCIAL_MCP_CLIENT=reviewer -- pnpm -C "$PWD/app" mcp`.
Also pass `TACHIKO_SOCIAL_HOME` in the launch environment if you changed it.
The loopback API trusts local processes. MCP tool arguments cannot select an
approver label.
