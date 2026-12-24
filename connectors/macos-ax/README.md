# axbridge

`axbridge` drives the official LINE and Discord desktop apps through macOS
Accessibility. Run the apps signed in. Build and test with Swift 6 or newer.
LINE parsing uses the English AX labels.

`axbridge` restarts itself as its own privacy-responsible process, so macOS
checks permissions against the binary, not the terminal or launchd job that
started it. In System Settings > Privacy & Security, add
`connectors/macos-ax/.build/release/axbridge` with the `+` button under
Accessibility, Full Disk Access (Notification Center database) and, for the OCR
fallback, Screen Recording. Run `scripts/signing-identity.sh` once before
building: it creates a self-signed certificate in the login keychain, and
`build.sh` signs with it so the permissions survive rebuilds. macOS may ask to let
`codesign` use the key; choose Always Allow. Without the certificate the build
is ad-hoc signed, and after each rebuild you must remove and add the binary
again in each list. Do the same once when switching to the certificate.

```sh
tachi-run --host -- connectors/macos-ax/scripts/build.sh
tachi-run --host -- connectors/macos-ax/scripts/test.sh
AXBRIDGE=connectors/macos-ax/.build/release/axbridge
```

| Command | JSON output |
| --- | --- |
| `axbridge line chats` | `chats` array with `name`, `preview`, `time`, `unread` |
| `axbridge line read --chat <name> [--limit N]` | `chat` and loaded `messages` oldest first, with `sender`, `text`, `time`, `date`, `direction`, `read` |
| `axbridge line send --chat <name>` | Reads UTF-8 text from stdin and returns `{"ok":true}` |
| `axbridge discord read` | `channelId` and loaded `messages` with `id`, `sender`, `text`, `time` |
| `axbridge notifications [--since <unix seconds>] [--app line\|discord]` | `notifications` with `platform`, `title`, `subtitle`, `body`, `threadId`, `messageId`, `deliveredAt`, and `recordId` |

Failures exit nonzero with a JSON `error` on stderr. LINE list and read commands
report `Accessibility` or `Vision OCR` on stderr and keep JSON on stdout.
`line chats` returns readable rows in the visible chat list. Keep the list at
the top to watch for new messages. Opening a LINE chat can mark it read.
`line read --limit N` uses LINE's available AX scroll controls to load older
rows when necessary. The requested limit is a maximum and messages stay oldest
first. A message with no preceding date separator has `date: null`. LINE
omits the sender on outgoing rows. Those rows use `Me` as the sender.
Outside Keep Memo, the AX text alone can be ambiguous when a row has a comma
and no read receipt. With Screen Recording permission, the CLI uses OCR to
infer direction for those rows while they are visible and gathers the message
history through AX.

If LINE's AX tree is unavailable, the CLI attempts to recover it while LINE
keeps running. The OCR fallback reads only the visible region of the requested
window in memory. It requires macOS 14 or newer and Screen Recording permission.
OCR infers message direction from the layout and uses the chat name for
incoming messages.

LINE send activates LINE, raises the requested chat, and restores the
previously frontmost app after sending. It verifies that search returns one
exact match and focuses that chat, even when a same-named window is already
open. It refuses to send if the recipient is ambiguous or the composer has a draft.
It types through the ASCII-capable keyboard layout so an active input method
(Zhuyin, Japanese, ...) cannot alter the text, and selects the user's input source
again afterwards. If the composer text does not match exactly, it leaves the
composer as is and sends nothing.

`notifications` reads the local Notification Center database in read-only
mode. It leaves app focus and chat read state alone. It returns delivered
rows oldest first, and `--since` includes the given Unix timestamp. Discord
message notifications include channel and message IDs as strings. LINE
notification records use null IDs and preserve the title and body as shown
in the notification.

On the development Mac, 10 LINE notifications had four distinct titles.
None had a subtitle, thread ID, or a body that began with a sender-style
`name: ` prefix. The AX chat list and search exposed no comparable rows
for those titles during the check. Exact 1:1 title matching and group
title and sender formatting remain unconfirmed.

## Manual live checks

Open LINE's main chat list and the Discord channel or DM to read. Run these
from the repository root after building. The checks print counts and booleans.
Only the Keep Memo check sends a message.

```sh
set -o pipefail
"$AXBRIDGE" line chats | jq -e '.chats |
  if all((.name | type) == "string" and (.preview | type) == "string" and
         (.time | type) == "string" and (.unread | type) == "number")
  then if length >= 10 then length else error("fewer than 10 visible LINE chats") end
  else error("invalid LINE chat fields") end'

message="axbridge test $(date +%s)"
printf '%s' "$message" | "$AXBRIDGE" line send --chat "Keep Memo"
"$AXBRIDGE" line read --chat "Keep Memo" --limit 5 |
  jq -e --arg expected "$message" '.messages[-1] | .text == $expected and .direction == "out"'

"$AXBRIDGE" discord read | jq -e '
  (.channelId | length) > 0 and (.messages | length) > 0 and
  (.messages | all((.id | length) > 0))'
```

The read check confirms the test text is the newest Keep Memo message.
