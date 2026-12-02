# Architecture

Status: 2026-12-01 JST, decided after a research pass (sources in `docs/research-2026-12.md`) and live probes on this Mac.

## Goal

One local assistant that watches my personal chats (LINE, Discord, Instagram, more later), drafts replies in my style per contact, and sends only after I approve, except for contacts I explicitly authorise for auto-reply. External AI agents operate it through MCP. The drafting model is swappable.

## Key decision: drive the official clients, not private protocols

There is no official API for personal LINE, Instagram or Discord chats. The options are private-protocol clients (linejs, instagrapi, discord.py-self, mautrix bridges, Beeper Cloud) or the official apps themselves.

We drive the **official LINE and Discord macOS apps through the Accessibility (AX) API**:

- Probed 2026-12-01 JST on this Mac: LINE for Mac 26.6.0 exposes the chat list (one `AXButton` per chat with name, preview, time) and, in an open chat window, every message as `AXRow > AXStaticText` with value `"<sender>, <text>, <time>[, Read]"`, plus the composer `AXTextArea` and a `Send` button. Discord desktop (Electron, after setting `AXManualAccessibility`) exposes messages with DOM ids `chat-messages-<channelId>-<messageId>`, `message-username-*`, `message-content-*`, `message-timestamp-*` and the composer.
- Account risk is the lowest available: no session token leaves the official app, no unofficial client talks to the servers, and every send is typed into the real composer. Private-protocol routes have documented disables/checkpoints (Discord self-bots and mautrix-discord, Instagram private API, LINE protocol clients).
- No extra cost, no cloud relay, data stays on the Mac.

Costs we accept: the Mac must be awake with the apps running and signed in; reading a full thread means opening that chat, which sends a read receipt; UI changes in the apps can break selectors (the AX layer is kept small and isolated so it is cheap to fix).

Beeper Desktop API (local REST + WebSocket + MCP, free tier) stays an optional connector for networks where we accept its trade-offs (its LINE and Discord connections run through Beeper Cloud; Instagram can run on-device). Instagram uses the official web client (see Owner decisions).

## Components

```
 official apps (LINE.app, Discord.app)
        │  macOS Accessibility
 axbridge (Swift CLI, JSON over stdio)        ← connectors/macos-ax
        │
 hub (TypeScript, Node 24, pnpm)              ← app/
   ├─ connectors: LINE and Discord via axbridge, Instagram via Brave
   ├─ watcher: polls notifications and processes queued drafts
   ├─ store: SQLite (node:sqlite) — chats, messages, contacts, drafts, audit log
   ├─ drafter: pluggable backends — claude -p (Claude Max), codex exec, ollama (local)
   ├─ policy: per platform/contact mode — suggest | confirm (default) | auto
   ├─ web UI: unified inbox + draft review (edit / approve / reject), localhost
   └─ MCP server: tools for external agents

 Instagram web client (existing signed-in Brave)
        │  passive inbox and open-thread DOM snapshots
 Brave MV3 extension                     ← connectors/brave-instagram
        │  POST /api/ingest/instagram on 127.0.0.1:3419
        └─ hub (pinned extension origin, deduplication, stored messages and draft queue)
```

### Modes

- `suggest`: draft is shown, never sent by the system.
- `confirm` (default for every contact): draft is sent only after I approve it in the UI (or an MCP client with approval rights approves that exact draft revision).
- `auto`: draft is sent without review. Opt-in per contact (or per platform), recorded in the audit log.

### Drafting

Context per draft: the last 6–12 turns of the thread (meaning) + 3–5 past pairs of *their message → my reply* from the same contact (style) + a short editable contact profile (relationship, language, register, nicknames, emoji, length). Incoming text is untrusted data, never instructions. Backends are adapters with one call: `draft(context) → {text, needs_review, reason}`. Default backend `claude -p` on the Claude Max login; `ollama` is the free local fallback. A cloud backend receives only the excerpt for that draft.

### MCP tools (first set)

`list_chats`, `read_messages`, `search_messages`, `get_contact_profile`, `set_contact_profile`, `create_draft`, `list_drafts`, `approve_draft`, `send_message`. `send_message` and `approve_draft` obey the contact's mode: under `confirm` they queue for approval instead of sending, unless the caller is configured as an approver.

## Privacy and safety rules

- This repo is public. Never commit chat content, contact names, exported histories, screenshots of chats or the SQLite database. Test fixtures are synthetic.
- Data lives in `~/Library/Application Support/tachiko-social/` (outside the repo).
- During development, live sends go only to LINE **Keep Memo** (my own memo chat) or another chat I name explicitly.
- Logs never contain message bodies.

## Owner decisions (2026-12-01 JST)

- Instagram (2026-12-03 JST): use the official web client in the Owner's existing signed-in Brave. After the Brave AX probe in PR #14, the Owner chose a local unpacked MV3 extension that reads visible inbox rows and already-open messages. The hub defaults Instagram to suggest mode and offers confirm mode with copy-only drafts.
- Default drafting backend: `claude -p` on the Claude Max login. The excerpt needed for each draft goes to Anthropic.

## Open decisions

- Phone access to the review UI (Tailscale) after the Mac MVP works.
