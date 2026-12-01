# tachiko-social-mcp

Personal AI messaging assistant. Read `docs/architecture.md` first; acceptance rows are in `docs/acceptance.md`.

## Rules

- **This repo is public.** Never commit chat content, real contact names, exported histories, chat screenshots, AX dumps of real chats, or the SQLite database. Fixtures are synthetic. Debug output that touches real chats stays in the scratch dir and is never pasted into commits, PRs or reports.
- Live sends during development go only to LINE **Keep Memo** unless the brief names another chat.
- Runtime data lives in `~/Library/Application Support/tachiko-social/`, never in the repo.
- Logs never contain message bodies.

## Layout and commands

- `connectors/macos-ax/` — Swift package `axbridge` (macOS Accessibility driver for LINE.app and Discord.app). Build: `connectors/macos-ax/scripts/build.sh` (release binary at `connectors/macos-ax/.build/release/axbridge`). Tests: `connectors/macos-ax/scripts/test.sh` (parsers only; live AX checks are manual commands documented in its README).
- `app/` — TypeScript hub (Node 24, pnpm): store, watcher, drafter, policy, web UI, MCP server. Tests: `pnpm -C app test` (vitest).
