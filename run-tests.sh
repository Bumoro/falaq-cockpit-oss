#!/bin/bash
# Run the test suite. The sources live under src/ but the tests use the deployed *flat* layout
# (`require('../watchers.js')`), matching ~/.claude/agent-dashboard/. So flatten src/ into a temp
# dir, copy test/ alongside, and run there. Zero impact on the live agent-dashboard server.
#
#   ./run-tests.sh                       # whole suite
#   ./run-tests.sh test/watchers.test.js # one file (path relative to repo/flat root)
set -e
REPO="$(cd "$(dirname "$0")" && pwd)"
# Never let a dispatch shell's live state or E2E controls leak into fixtures.
# Individual tests provide their own state directory and explicit test overrides.
unset COCKPIT_DIR CK_LAUNCHD CK_CHAT CK_TEST_MODE CK_TEST_CLOCK_FILE CK_TEST_PEER_DEBOUNCE_MS
unset CK_MIRROR_DIR CK_NODE_PATH CK_SETTINGS_FILE CK_REPO AGENT_DASHBOARD_PORT

# Single-suite lock: two concurrent suites double the server/ccusage load and the port sweep below would
# kill the other suite's servers. A kernel flock (not a mkdir/pid file): the OS drops it when its holder
# dies, so there is no stale-lock steal to race. fd 9 is closed for node so leaked test servers can't hold it.
# Opt out: CK_TEST_NO_LOCK=1.
LOCK=/tmp/ck-suite.flock
HAVE_LOCK=0
acquire_lock() {
  [ "${CK_TEST_NO_LOCK:-0}" = 1 ] && return 0
  exec 9>>"$LOCK"
  local waited=0
  until perl -MFcntl=:flock -e 'open(my $fh, ">&=", 9) or exit 2; exit(flock($fh, LOCK_EX | LOCK_NB) ? 0 : 1)'; do
    if [ "$waited" -ge 1800 ]; then
      echo "ERROR: gave up after 30 min waiting for the suite lock held by pid $(cat "$LOCK.pid" 2>/dev/null || echo '?') ($LOCK)" >&2
      exit 1
    fi
    echo "waiting for suite lock held by pid $(cat "$LOCK.pid" 2>/dev/null || echo '?')"
    sleep 5; waited=$((waited + 5))
  done
  echo $$ > "$LOCK.pid"
  HAVE_LOCK=1
}
release_lock() {
  [ "$HAVE_LOCK" = 1 ] || return 0
  exec 9>&-
  HAVE_LOCK=0
}
T=""; TMUX_SANDBOX=""
cleanup() {
  local rc=$?
  set +e   # kill-server exits 1 when nothing landed on the sandbox; that must not abort cleanup
  release_lock
  [ -n "$REAL_TMUX" ] && [ -n "$TMUX_SANDBOX" ] && TMUX_TMPDIR="$TMUX_SANDBOX" "$REAL_TMUX" kill-server 2>/dev/null
  [ -n "$T" ] && rm -rf "$T"
  [ -n "$TMUX_SANDBOX" ] && rm -rf "$TMUX_SANDBOX"
  # A just-killed test server can still run one last `tmux ls`, recreating tmux-$UID/ — sweep again.
  [ -n "$TMUX_SANDBOX" ] && (sleep 10; rm -rf "$TMUX_SANDBOX") >/dev/null 2>&1 &
  exit $rc
}
trap cleanup EXIT
acquire_lock
# Kill leaked cockpit servers squatting the 39xx test ports (never 3847 — the live server).
# A leftover listener makes port-fixed tests silently talk to the WRONG server and fail with
# baffling assertion diffs. Only processes running a cockpit server.js are touched.
if [ "${CK_TEST_SKIP_PORT_CLEANUP:-0}" != 1 ]; then
for pid in $(lsof -nP -tiTCP:3899-3963 -sTCP:LISTEN 2>/dev/null); do
  if ps -o args= -p "$pid" 2>/dev/null | grep -q "server\.js"; then
    echo "Killing leaked test server pid $pid ($(ps -o args= -p "$pid" | head -c 80))"
    kill "$pid" 2>/dev/null || true
  fi
done
fi
# Parallel dispatch worktrees may own legitimate listeners in that range. Set
# CK_TEST_SKIP_PORT_CLEANUP=1 to leave their processes alone during validation.
# Backstop: no test may touch the live tmux server (/tmp/tmux-$UID/default). Any code path that
# reaches a real tmux binary gets a private socket dir instead. $TMUX/$TMUX_PANE must go too — a
# tmux client inside tmux follows $TMUX's socket and ignores TMUX_TMPDIR. Short /tmp path because
# unix socket paths cap at ~104 bytes. On exit, kill whatever landed on the private server.
T="$(mktemp -d "${TMPDIR:-/tmp}/ckwt.XXXXXX")"
TMUX_SANDBOX="$(mktemp -d /tmp/cktmux.XXXXXX)"
export TMUX_TMPDIR="$TMUX_SANDBOX"
unset TMUX TMUX_PANE
REAL_TMUX="$(command -v /opt/homebrew/bin/tmux tmux 2>/dev/null | head -1)"
cp -R "$REPO/src/." "$T/"            # src contents incl. the watchers/ subdir -> flat root
cp -R "$REPO/bin" "$T/bin"            # CLI accompanies the flattened shared client
rm -rf "$T/test"; cp -R "$REPO/test" "$T/test"
cd "$T"
if [ "$#" -gt 0 ]; then FILES="$*"; else FILES="$(ls test/*.test.js)"; fi
export CK_REPO_ROOT="$REPO"
# Tests opt in to a separately allocated remote listener; never bind the production remote port.
export CK_REMOTE_PORT=0
# Tests must never inspect or restart the user's real launchd job. Model definite job absence;
# a generic failure now correctly refuses detached startup. Fixtures override this stub.
printf '#!/bin/sh\nexit 113\n' > "$T/launchctl-not-found"
chmod +x "$T/launchctl-not-found"
export CK_LAUNCHCTL="$T/launchctl-not-found"
# Model discovery must never consult real provider CLIs/catalogs in tests.
export CK_MODELS_DISABLE_REFRESH=1
export CK_MODELS_CACHE="$T/model-fixtures/missing-cache.json"
export CK_CLAUDE_CATALOG_DIR="$T/model-fixtures/claude"
export CK_CODEX_BIN="$T/model-fixtures/no-codex"
export CK_CODEX_MODELS_CACHE="$T/model-fixtures/no-codex-cache.json"
export CK_CODEX_CONFIG="$T/model-fixtures/no-config.toml"
export CK_AGY_BIN="$T/model-fixtures/no-agy"
# Test servers must never spawn the real ccusage (npx ccusage@latest) or local-llm (Ollama):
# SIGTERM teardown orphans them and they load the whole machine. Tests that need output set their own stub.
export CK_CCUSAGE_CMD="${CK_CCUSAGE_CMD:-/usr/bin/false}"
export CK_LOCAL_LLM_BIN="${CK_LOCAL_LLM_BIN:-/usr/bin/false}"
node --test --test-concurrency=1 $FILES 9>&-
