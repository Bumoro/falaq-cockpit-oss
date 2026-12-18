#!/bin/bash
# Install only after review. --dry-run and --stage never call launchctl.
set -euo pipefail
DRY_RUN=0
STAGE=''
if [ "$#" -eq 1 ] && [ "$1" = '--dry-run' ]; then
  DRY_RUN=1
elif [ "$#" -eq 2 ] && [ "$1" = '--stage' ] && [ -n "$2" ]; then
  STAGE="$2"
elif [ "$#" -ne 0 ]; then
  echo 'Usage: install-launchd.sh [--dry-run | --stage OUTPUT_PLIST]' >&2
  echo 'Environment: CK_MIRROR_DIR (default: $HOME/.claude/agent-dashboard), CK_NODE_PATH (default: /opt/homebrew/bin/node)' >&2
  exit 2
fi
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
TARGET="$HOME/Library/LaunchAgents/com.falaq.cockpit.plist"
RENDERED="$(mktemp "${TMPDIR:-/tmp}/ck-launchd.XXXXXX")"
trap 'rm -f "$RENDERED"' EXIT
NODE_BIN="${CK_NODE_PATH:-$(command -v node)}"
"$NODE_BIN" - "$SCRIPT_DIR/com.falaq.cockpit.plist.template" "$RENDERED" <<'NODE'
const fs = require('fs');
const path = require('path');
const values = {
  __HOME__: process.env.HOME,
  __MIRROR__: process.env.CK_MIRROR_DIR || path.join(process.env.HOME, '.claude/agent-dashboard'),
  __NODE__: process.env.CK_NODE_PATH || '/opt/homebrew/bin/node',
};
for (const value of Object.values(values)) {
  if (!path.isAbsolute(value)) throw new Error('HOME, CK_MIRROR_DIR and CK_NODE_PATH must be absolute paths');
}
const escape = value => value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
const rendered = fs.readFileSync(process.argv[2], 'utf8').replace(/__HOME__|__MIRROR__|__NODE__/g, key => escape(values[key]));
fs.writeFileSync(process.argv[3], rendered);
NODE
plutil -lint "$RENDERED" >/dev/null
if [ -n "$STAGE" ]; then
  mkdir -p "$(dirname "$STAGE")"
  install -m 644 "$RENDERED" "$STAGE"
  echo "Staged $STAGE (not installed or loaded)"
  exit 0
fi
if [ "$DRY_RUN" -eq 1 ]; then
  EXISTING=/dev/null
  [ ! -f "$TARGET" ] || EXISTING="$TARGET"
  # diff returns 1 for expected differences, but real failures must still fail the installer.
  diff -u --label "$TARGET (existing)" --label "$TARGET (rendered)" "$EXISTING" "$RENDERED" || {
    result=$?
    [ "$result" -eq 1 ] || exit "$result"
  }
  exit 0
fi
mkdir -p "$(dirname "$TARGET")"
if [ -f "$TARGET" ]; then
  cp -p "$TARGET" "$TARGET.backup-$(date +%Y%m%d-%H%M%S)-$$"
fi
install -m 644 "$RENDERED" "$TARGET"
DOMAIN="gui/$(id -u)"
launchctl bootout "$DOMAIN/com.falaq.cockpit" 2>/dev/null || true
launchctl bootstrap "$DOMAIN" "$TARGET"
echo "Installed $TARGET"
