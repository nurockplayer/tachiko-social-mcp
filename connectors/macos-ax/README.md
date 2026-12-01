# axbridge

`axbridge` drives the official LINE and Discord desktop apps through macOS
Accessibility. Run the apps signed in and grant Accessibility permission to
the process launching the CLI. Build and test with Swift 6 or newer. LINE
parsing uses the English AX labels.

```sh
tachi-run --host -- nice -n 15 swift build -c release --package-path connectors/macos-ax
tachi-run --host -- connectors/macos-ax/scripts/test.sh
AXBRIDGE=connectors/macos-ax/.build/release/axbridge
```

| Command | JSON output |
| --- | --- |
| `axbridge line chats` | `chats` array with `name`, `preview`, `time`, `unread` |
| `axbridge line read --chat <name> [--limit N]` | `chat` and loaded `messages` oldest first, with `sender`, `text`, `time`, `date`, `direction`, `read` |
| `axbridge line send --chat <name>` | Reads UTF-8 text from stdin and returns `{"ok":true}` |
| `axbridge discord read` | `channelId` and loaded `messages` with `id`, `sender`, `text`, `time` |

Failures exit nonzero with a JSON `error` on stderr. LINE list and read commands
report `Accessibility` or `Vision OCR` on stderr and keep JSON on stdout.
`line chats` returns readable rows in the visible chat list. Keep the list at
the top to watch for new messages. Opening a LINE chat can mark it read.
`line read --limit N` uses LINE's available AX scroll controls to load older
rows when necessary. The requested limit is a maximum and messages stay oldest
first. A message with no preceding date separator has `date: null`. LINE
omits the sender on outgoing rows. Those rows use `Me` as the sender.
A senderless row with a comma and no read receipt is ambiguous in the plain
AX value outside Keep Memo.

If LINE's AX tree is unavailable, the CLI attempts to recover it while LINE
keeps running. The OCR fallback reads only the visible region of the requested
window in memory. It requires macOS 14 or newer and Screen Recording permission.
OCR infers message direction from the layout and uses the chat name for
incoming messages.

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
