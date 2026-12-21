#!/bin/sh
# Builds the OCR helper and runs it in the background at every login.
set -e
cd "$(dirname "$0")"

LABEL=io.github.erige005.noichu
DIR="$HOME/Library/Application Support/NoiChu"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

mkdir -p "$DIR" "$HOME/Library/LaunchAgents"
echo "Đang biên dịch helper…"
swiftc -O -swift-version 5 helper/main.swift -o "$DIR/noi-chu-helper"

cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$DIR/noi-chu-helper</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardErrorPath</key><string>$DIR/helper.log</string>
</dict>
</plist>
PLIST

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
sleep 1
if curl -s -H "X-Noi-Chu: 1" http://127.0.0.1:47853/ping | grep -q ok; then
  echo "Xong. Helper đang chạy ngầm và sẽ tự bật mỗi khi đăng nhập."
else
  echo "Helper chưa trả lời, xem log: $DIR/helper.log"
  exit 1
fi
