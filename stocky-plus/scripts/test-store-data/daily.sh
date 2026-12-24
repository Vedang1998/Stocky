#!/bin/bash
# Daily test-store sales on the owner's Mac.
#   daily.sh install   copies this script and a pinned tsx to
#                      ~/Library/Application Support/propo-test-store-data and registers a
#                      launchd job that runs that copy at 05:30 every day (macOS runs a missed
#                      time when the Mac wakes; days it was off are caught up by run.ts)
#   daily.sh           (the installed copy) refreshes a private worktree of origin/main and
#                      sells the missing days
# What launchd starts lives outside the checkout, so it does not depend on the branch the
# checkout has open; run.ts always comes from origin/main. Rerun install after changing this file.
# Do not run run.ts by hand while the daily job is running; its lock refuses a second run.
set -euo pipefail

label="com.propo.test-store-data"
home_dir="$HOME/Library/Application Support/propo-test-store-data"
log="$HOME/Library/Logs/$label.log"
tsx_version="4.19.3"

if [ "${1:-}" = install ]; then
  # The main checkout, also when install is run from one of its worktrees.
  git_dir="$(git -C "$(dirname "$0")" rev-parse --path-format=absolute --git-common-dir)"
  repo="$(dirname "$git_dir")"
  mkdir -p "$home_dir"
  cp "$0" "$home_dir/daily.sh"
  chmod +x "$home_dir/daily.sh"
  printf '%s\n' "$repo" >"$home_dir/repo-path"
  npm install --prefix "$home_dir" --no-save --no-fund --no-audit "tsx@$tsx_version" >/dev/null
  plist="$HOME/Library/LaunchAgents/$label.plist"
  mkdir -p "$(dirname "$plist")"
  cat >"$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key><array><string>$home_dir/daily.sh</string></array>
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

notify_failure() {
  osascript -e "display notification \"Test-store sales run failed. See $log\" with title \"ProPo test store\"" || true
}
trap notify_failure ERR

repo="$(cat "$home_dir/repo-path")"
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
caffeinate -i "$home_dir/node_modules/.bin/tsx" scripts/test-store-data/run.ts sell
