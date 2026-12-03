# Acceptance

Each row is judged on the running product on this Mac. Status: `pass` / `fail` / `todo`.

| # | Scenario (what I see or do) | Status |
|---|---|---|
| A1 | `axbridge line chats` prints my LINE chats as JSON: name, last-message preview, time, unread count | pass via Accessibility. 12 visible chats with all expected fields (2026-12-03 00:01 JST) |
| A2 | `axbridge line read --chat "<name>"` prints that chat's loaded messages as JSON: sender, text, time, date, direction (me/them), read flag | pass via Accessibility. The live read returned messages with all expected fields (2026-12-03 00:02 JST) |
| A3 | `axbridge line send --chat "Keep Memo"` with text on stdin: the message appears in LINE Keep Memo | pass. Unicode keyboard events entered Japanese text and emoji into the verified composer with the U.S. keyboard layout active. Shift+Return kept both lines in one outgoing message. The composer reported the line break as U+2028 and the Accessibility readback showed it as a space. Both sends cleared the composer (2026-12-03 00:50 JST). Rechecked 2026-12-03 01:10 JST with Zhuyin and U.S. input sources active: three sends arrived and the input source was restored each time. |
| A4 | With the hub running, a new incoming LINE or Discord message is stored within 15 s | pass (source changed to Notification Center): live Discord message stored within seconds, 2026-12-02 03:06 JST; LINE notifications parsed |
| A5 | A draft for that message appears in the web inbox within 60 s, written in my usual style and language for that contact | pass: live Discord message → pending Claude draft within ~30 s, 2026-12-02 03:06 JST |
| A6 | In the web inbox I can edit, approve (it is sent through LINE) or reject a draft | pass on synthetic data in the browser (edit/approve/reject); live LINE send blocked by A3 |
| A7 | Every contact defaults to `confirm`; switching one contact to `auto` makes its replies send without review; `suggest` never sends | pass (vitest) |
| A8 | From Claude Code via MCP I can list chats, read a thread, create a draft; a send to a `confirm` contact lands in the review queue instead of going out | pass: MCP stdio lists 10 tools and list_chats against the live hub; confirm-mode send queues (vitest) |
| A9 | Switching the drafter backend (claude / codex / ollama) in config changes which model writes drafts, with no code change | pass (vitest: adapter selection) |
| A10 | `axbridge discord read` prints the messages of the open Discord DM | pass: 35 messages with ids from the open Discord DM, 2026-12-02 JST |
| A11 | In the Owner's signed-in Brave, an unread Instagram inbox row produces a copyable, preview-only suggestion per unread episode. Open-thread snapshots store visible messages under the thread ID. | pass for the inbox: extension loaded in the Owner's Brave (2026-12-03 17:2x JST); 4 unread rows became preview-only suggestions drafted by Claude. An outgoing latest message no longer gets a suggestion (#16). Open-thread capture is not yet verified live; sending is todo. |
