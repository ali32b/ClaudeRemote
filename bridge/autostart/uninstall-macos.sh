#!/bin/sh
# Removes the LaunchAgent installed by install-macos.sh and stops the bridge
# it started. A bridge you started by hand is not touched.
set -eu

label=com.clauderemote.bridge
plist="$HOME/Library/LaunchAgents/$label.plist"
support="$HOME/Library/Application Support/ClaudeRemote"

launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || launchctl unload "$plist" 2>/dev/null || true
rm -f "$plist"
rm -f "$support/launch.sh"
rmdir "$support" 2>/dev/null || true

echo "Removed $label. The bridge it started has been stopped."
