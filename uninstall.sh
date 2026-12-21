#!/bin/sh
LABEL=io.github.erige005.noichu
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
rm -rf "$HOME/Library/Application Support/NoiChu"
echo "Đã gỡ helper."
