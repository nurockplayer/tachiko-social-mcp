# Acceptance

Each row is judged on the running product on this Mac. Status: `pass` / `fail` / `todo`.

| # | Scenario (what I see or do) | Status |
|---|---|---|
| A1 | `axbridge line chats` prints my LINE chats as JSON: name, last-message preview, time, unread count | todo |
| A2 | `axbridge line read --chat "<name>"` prints that chat's loaded messages as JSON: sender, text, time, date, direction (me/them), read flag | todo |
| A3 | `axbridge line send --chat "Keep Memo"` with text on stdin: the message appears in LINE Keep Memo | todo |
| A4 | With the hub running, a new incoming LINE message is stored within 15 s | todo |
| A5 | A draft for that message appears in the web inbox within 60 s, written in my usual style and language for that contact | todo |
| A6 | In the web inbox I can edit, approve (it is sent through LINE) or reject a draft | todo |
| A7 | Every contact defaults to `confirm`; switching one contact to `auto` makes its replies send without review; `suggest` never sends | todo |
| A8 | From Claude Code via MCP I can list chats, read a thread, create a draft; a send to a `confirm` contact lands in the review queue instead of going out | todo |
| A9 | Switching the drafter backend (claude / codex / ollama) in config changes which model writes drafts, with no code change | todo |
| A10 | `axbridge discord read` prints the messages of the open Discord DM | todo |
| A11 | Instagram DMs in a signed-in Brave window: `axbridge instagram` lists threads, reads the open thread, sends to a chat I name | todo |
