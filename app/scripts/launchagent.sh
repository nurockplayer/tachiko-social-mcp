#!/bin/sh
# Install or remove a LaunchAgent that keeps the hub running after login.
# Usage: app/scripts/launchagent.sh install | uninstall
set -eu

label=local.tachiko-social.hub
plist="$HOME/Library/LaunchAgents/$label.plist"
log="$HOME/Library/Logs/tachiko-social-hub.log"
domain="gui/$(id -u)"
app=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }

case "${1:-}" in
install)
    # Resolve symlinks so the agent survives version-manager shell sessions.
    node=$(realpath "${NODE:-$(command -v node)}")
    # Keep the installing shell's PATH so axbridge and the drafter CLI resolve as they do there.
    path=$(xml "$(dirname "$node"):$PATH")
    home_env=
    if [ -n "${TACHIKO_SOCIAL_HOME:-}" ]; then
        home_env="<key>TACHIKO_SOCIAL_HOME</key><string>$(xml "$TACHIKO_SOCIAL_HOME")</string>"
    fi
    node=$(xml "$node"); app_xml=$(xml "$app"); log_xml=$(xml "$log")
    mkdir -p "$(dirname "$plist")" "$(dirname "$log")"
    launchctl bootout "$domain/$label" 2>/dev/null || true
    cat > "$plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array><string>$node</string><string>src/start.ts</string></array>
  <key>WorkingDirectory</key><string>$app_xml</string>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>$path</string>$home_env</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>Nice</key><integer>10</integer>
  <key>StandardOutPath</key><string>$log_xml</string>
  <key>StandardErrorPath</key><string>$log_xml</string>
</dict>
</plist>
EOF
    plutil -lint -s "$plist"
    launchctl bootstrap "$domain" "$plist"
    echo "Installed $label. Log: $log"
    ;;
uninstall)
    launchctl bootout "$domain/$label" 2>/dev/null || true
    rm -f "$plist"
    echo "Removed $label"
    ;;
*)
    echo "Usage: $0 install | uninstall" >&2
    exit 2
    ;;
esac
