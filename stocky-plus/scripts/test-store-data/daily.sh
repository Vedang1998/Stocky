#!/bin/bash
# Daily test-store sales on the owner's Mac.
#   daily.sh install   registers a launchd job that runs this script at 05:30 every day
#                      (macOS runs a missed time when the Mac wakes; days it was off are
#                      caught up by run.ts itself)
#   daily.sh           refreshes a private worktree of origin/main and sells the missing days
# The worktree keeps the run off whatever branch the main checkout has open.
set -euo pipefail

repo="$(cd "$(dirname "$0")/../../.." && pwd)"
label="com.propo.test-store-data"
log="$HOME/Library/Logs/$label.log"

if [ "${1:-}" = install ]; then
  plist="$HOME/Library/LaunchAgents/$label.plist"
  mkdir -p "$(dirname "$plist")"
  cat >"$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key><array><string>$repo/stocky-plus/scripts/test-store-data/daily.sh</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>$PATH</string></dict>
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>5</integer><key>Minute</key><integer>30</integer></dict>
  <key>StandardOutPath</key><string>$log</string>
  <key>StandardErrorPath</key><string>$log</string>
</dict>
</plist>
PLIST
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$plist"
  echo "Installed $label; log at $log"
  exit 0
fi

worktree="$repo/.worktrees/test-store-data"
grep -qx '.worktrees/' "$repo/.git/info/exclude" 2>/dev/null || echo '.worktrees/' >>"$repo/.git/info/exclude"
git -C "$repo" fetch --quiet origin main
if [ -d "$worktree" ]; then
  git -C "$worktree" checkout --quiet --detach origin/main
else
  git -C "$repo" worktree add --quiet --detach "$worktree" origin/main
fi

echo "=== $(date -u +%FT%TZ) test-store sales run at $(git -C "$worktree" rev-parse --short HEAD)"
cd "$worktree/stocky-plus"
exec "$repo/stocky-plus/node_modules/.bin/tsx" scripts/test-store-data/run.ts sell
