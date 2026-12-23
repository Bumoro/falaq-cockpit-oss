#!/bin/bash
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO="${CK_REPO:-$SCRIPT_DIR}"
MIRROR="${CK_MIRROR_DIR:-$HOME/.claude/agent-dashboard}"
PORT="${AGENT_DASHBOARD_PORT:-3847}"
LAUNCHCTL="${CK_LAUNCHCTL:-launchctl}"
LAUNCHD_JOB="gui/$UID/com.falaq.cockpit"
PIDFILE="server.pid"
if [ -n "${AGENT_DASHBOARD_PORT:-}" ]; then
  PIDFILE="server-$PORT.pid"
fi

DRY_RUN=0
SKIP_TESTS=0
NO_RESTART=0

usage() {
  cat <<EOF
Usage: ./deploy.sh [--dry-run|-n] [--skip-tests] [--no-restart] [-h|--help]

Sync whitelisted Falaq Cockpit sources to the agent dashboard mirror and restart it.

Environment:
  AGENT_DASHBOARD_PORT  Port to restart (default: 3847)
  CK_MIRROR_DIR         Mirror directory (default: \$HOME/.claude/agent-dashboard)
  CK_SETTINGS_FILE      Explicit settings target (allows hook merge for custom mirrors)
  CK_REPO               Source repo directory (default: this script's directory)
  CK_LAUNCHCTL          launchctl executable override (for isolated tests)
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run|-n) DRY_RUN=1 ;;
    --skip-tests) SKIP_TESTS=1 ;;
    --no-restart) NO_RESTART=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown flag: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

# Keep deploy and first-time install in lockstep from one reviewed source list.
if [ ! -s "$REPO/files.whitelist" ]; then
  echo "Missing or empty $REPO/files.whitelist — refusing to deploy an empty file set" >&2
  exit 1
fi
WHITELIST="$(cat "$REPO/files.whitelist")"

# Runtime files normally live under src; the executable lives at the repo root.
source_file() {
  case "$1" in
    bin/ck) printf '%s/bin/ck' "$REPO" ;;
    *) printf '%s/src/%s' "$REPO" "$1" ;;
  esac
}

merge_hooks() {
  # Disposable/custom mirrors must never leave global hooks pointing at a deleted path.
  if [ "$MIRROR" != "$HOME/.claude/agent-dashboard" ] && [ -z "${CK_SETTINGS_FILE:-}" ]; then
    echo "Skipping global Cockpit hook merge for custom mirror: $MIRROR (set CK_SETTINGS_FILE explicitly to merge)"
  elif [ "$DRY_RUN" -eq 1 ]; then
    echo "WOULD merge Cockpit hooks (with settings backup)"
  else
    CK_MIRROR_DIR="$MIRROR" node "$MIRROR/install-hooks.js" --merge
  fi
}

install_ck_link() {
  local target="$MIRROR/bin/ck" link="$HOME/.local/bin/ck"
  if [ -L "$link" ] && [ "$(readlink "$link")" = "$target" ]; then
    echo "Preserved Cockpit CLI link: $link"
  elif [ -e "$link" ] || [ -L "$link" ]; then
    echo "WARN: preserving foreign CLI path: $link" >&2
  elif [ "$DRY_RUN" -eq 1 ]; then
    echo "WOULD symlink: $link -> $target"
  else
    mkdir -p "$HOME/.local/bin"
    # No -f: a path created concurrently must never be overwritten.
    ln -s "$target" "$link"
    echo "Linked Cockpit CLI: $link"
  fi
}

listener_pids() {
  lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null || true
}

mirror_server_pids() {
  pgrep -f "$MIRROR/server.js" 2>/dev/null || true
}

print_config_drift() {
  if [ -f "$REPO/src/config.json" ] && [ -f "$MIRROR/config.json" ]; then
    if ! diff -q "$REPO/src/config.json" "$MIRROR/config.json" >/dev/null 2>&1; then
      echo "WARN: config.json differs between source and mirror; preserving mirror/config.json"
    fi
  fi
}

wait_port_empty() {
  i=0
  while [ "$i" -lt 50 ]; do
    # A supervised listener may remain while a foreign process releases its socket.
    if [ -z "$(listener_pids | awk -v keep="${1:-}" '$0 != keep')" ]; then
      return 0
    fi
    sleep 0.1
    i=$((i + 1))
  done
  return 1
}

wait_live() {
  i=0
  while [ "$i" -lt 100 ]; do
    if curl -sf "http://127.0.0.1:$PORT/live" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.1
    i=$((i + 1))
  done
  return 1
}

echo "Falaq Cockpit deploy"
echo "  repo:   $REPO"
echo "  mirror: $MIRROR"
echo "  port:   $PORT"

if [ ! -d "$REPO/src" ]; then
  echo "Missing source directory: $REPO/src" >&2
  exit 1
fi
if [ ! -d "$MIRROR" ]; then
  echo "Missing mirror directory: $MIRROR" >&2
  exit 1
fi

if [ "$SKIP_TESTS" -eq 0 ] && [ "$DRY_RUN" -eq 0 ]; then
  echo "Running tests..."
  "$REPO/run-tests.sh"
elif [ "$SKIP_TESTS" -eq 1 ]; then
  echo "Skipping tests (--skip-tests)"
elif [ "$DRY_RUN" -eq 1 ]; then
  echo "Skipping tests for dry run"
fi

if [ "$DRY_RUN" -eq 1 ]; then
  LISTENER="$(listener_pids | tr '\n' ' ')"
  if [ -n "$LISTENER" ]; then
    echo "Current listener pid(s): $LISTENER"
  else
    echo "Current listener pid(s): none"
  fi
  echo "Planned source sync:"
  for f in $WHITELIST; do
    if [ ! -f "$(source_file "$f")" ]; then
      echo "  MISSING source: $f"
    elif [ ! -f "$MIRROR/$f" ]; then
      echo "  WOULD ADD: $f"
    elif diff -q "$(source_file "$f")" "$MIRROR/$f" >/dev/null 2>&1; then
      echo "  unchanged: $f"
    else
      echo "  WOULD UPDATE: $f"
    fi
  done
  install_ck_link
  merge_hooks
  print_config_drift
  if [ "$NO_RESTART" -eq 1 ]; then
    echo "Planned restart: none (--no-restart)"
  else
    echo "Planned restart: launchctl kickstart -k $LAUNCHD_JOB when loaded; otherwise SIGTERM current listener/server processes, then node \"$MIRROR/start.js\""
  fi
  exit 0
fi

BACKUP="$MIRROR/.deploy-backup-$(date +%s)"
# Only after a successful deploy: keep the newest five backups (this deploy's included).
prune_backups() {
  ls -1d "$MIRROR"/.deploy-backup-[0-9]* 2>/dev/null | awk -F'.deploy-backup-' '{print $NF "\t" $0}' |
    sort -rn | cut -f2- | tail -n +6 | while IFS= read -r old; do rm -rf "$old"; done
}
mkdir -p "$BACKUP"
for f in $WHITELIST; do
  if [ -f "$MIRROR/$f" ]; then
    mkdir -p "$BACKUP/$(dirname "$f")"
    cp -p "$MIRROR/$f" "$BACKUP/$f"
  fi
done
echo "Backup: $BACKUP"

print_config_drift

DEPLOY_HEAD="$(git -C "$REPO" rev-parse --verify HEAD 2>/dev/null || true)"
echo "Syncing whitelisted source files..."
for f in $WHITELIST; do
  if [ ! -f "$(source_file "$f")" ]; then
    echo "Missing source file: $(source_file "$f")" >&2
    exit 1
  fi
  mkdir -p "$MIRROR/$(dirname "$f")"
  # Atomic per-file: copy to a temp then mv (same fs) so an interrupted/failed copy
  # can never leave a truncated code file on the mirror to break a later restart.
  cp -p "$(source_file "$f")" "$MIRROR/$f.deploy-tmp"
  mv "$MIRROR/$f.deploy-tmp" "$MIRROR/$f"
done

# Stamp the repo location so runtime code (the nondev-profile __COCKPIT__ deny floors) can find the
# real source checkout on any machine — teammates may clone anywhere, and env vars don't reach the
# long-lived server.
# Record the MAIN clone, not whichever worktree happens to deploy — the auto-updater pulls this
# path, and worktrees get removed after merge (which would silently disable updates).
MAIN_ROOT="$(dirname "$(git -C "$REPO" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" 2>/dev/null)"
[ -n "$MAIN_ROOT" ] && [ -d "$MAIN_ROOT/.git" ] || MAIN_ROOT="$REPO"
printf '%s' "$MAIN_ROOT" > "$MIRROR/.repo-root.deploy-tmp"
mv "$MIRROR/.repo-root.deploy-tmp" "$MIRROR/.repo-root"

echo "Verifying sync..."
for f in $WHITELIST; do
  SRC_SUM="$(shasum "$(source_file "$f")" | awk '{print $1}')"
  MIRROR_SUM="$(shasum "$MIRROR/$f" | awk '{print $1}')"
  if [ "$SRC_SUM" != "$MIRROR_SUM" ]; then
    echo "Checksum mismatch after sync: $f" >&2
    exit 1
  fi
done

install_ck_link

# Manual and updater deploys share the same settings-target guard.
merge_hooks

if [ "$NO_RESTART" -eq 1 ]; then
  echo "Synced, not restarted (--no-restart)"
  prune_backups
  exit 0
fi

echo "Restarting cockpit server..."
VERIFY_OK=1
SUPERVISED=0
if JOB_INFO="$("$LAUNCHCTL" print "$LAUNCHD_JOB" 2>/dev/null)"; then
  SUPERVISED=1
  JOB_PID="$(printf '%s\n' "$JOB_INFO" | awk '$1 == "pid" && $2 == "=" && $3 ~ /^[1-9][0-9]*$/ {print $3; exit}')"
  echo "Restarting supervised job: $LAUNCHD_JOB"
  FOREIGN=0
  for pid in $(listener_pids); do
    if [ "$pid" != "$JOB_PID" ]; then
      echo "SIGTERM listener pid $pid (not launchd job pid ${JOB_PID:-none})"
      kill "$pid" 2>/dev/null || true
      FOREIGN=1
    fi
  done
  if [ "$FOREIGN" -eq 1 ] && ! wait_port_empty "$JOB_PID"; then
    echo "❌ Foreign listener on port $PORT did not clear after SIGTERM" >&2
    VERIFY_OK=0
  fi
  # Keep launchd attached to the replacement HTTP process. Never detach a replacement
  # behind a loaded job, even when kickstart fails.
  if [ "$VERIFY_OK" -eq 1 ]; then
    if ! "$LAUNCHCTL" kickstart -k "$LAUNCHD_JOB"; then
      echo "❌ launchctl kickstart failed for $LAUNCHD_JOB" >&2
      VERIFY_OK=0
    fi
  fi
else
  SIGNALED=""
  LISTENER="$(listener_pids || true)"
  for pid in $LISTENER; do
    echo "SIGTERM listener pid $pid"
    kill "$pid" 2>/dev/null || true
    SIGNALED="$SIGNALED $pid"
  done

  OTHERS="$(mirror_server_pids || true)"
  for pid in $OTHERS; do
    ALREADY=0
    for seen in $SIGNALED; do
      if [ "$pid" = "$seen" ]; then ALREADY=1; fi
    done
    if [ "$ALREADY" -eq 0 ]; then
      echo "SIGTERM mirror server pid $pid"
      kill "$pid" 2>/dev/null || true
    fi
  done

  if ! wait_port_empty; then
    echo "Port $PORT did not clear after SIGTERM" >&2
    exit 1
  fi

  # Guarded: never let a non-zero start.js abort before verify — otherwise set -e would
  # exit here with the old listener already SIGTERM'd and no ❌/restore hint printed.
  node "$MIRROR/start.js" || echo "WARN: start.js exited non-zero; proceeding to verify" >&2
fi

if ! wait_live; then
  echo "Verify failed: /live did not return HTTP 200" >&2
  VERIFY_OK=0
fi

LISTENER_LINES="$(listener_pids || true)"
LISTENER_COUNT="$(printf "%s\n" "$LISTENER_LINES" | sed '/^$/d' | wc -l | tr -d ' ')"
LIVE_PID="$(printf "%s\n" "$LISTENER_LINES" | sed '/^$/d' | head -n 1)"
if [ "$LISTENER_COUNT" != "1" ]; then
  echo "Verify failed: expected exactly one listener on :$PORT, found $LISTENER_COUNT" >&2
  VERIFY_OK=0
fi

if [ "$SUPERVISED" -eq 1 ]; then
  JOB_INFO="$("$LAUNCHCTL" print "$LAUNCHD_JOB" 2>/dev/null || true)"
  JOB_PID="$(printf '%s\n' "$JOB_INFO" | awk '$1 == "pid" && $2 == "=" && $3 ~ /^[1-9][0-9]*$/ {print $3; exit}')"
  if [ -z "$JOB_PID" ] || [ "$LIVE_PID" != "$JOB_PID" ]; then
    echo "❌ Verify failed: listener ${LIVE_PID:-none} != launchd job pid ${JOB_PID:-none}" >&2
    VERIFY_OK=0
  fi
fi

if [ ! -f "$MIRROR/$PIDFILE" ]; then
  echo "Verify failed: missing pid file $MIRROR/$PIDFILE" >&2
  VERIFY_OK=0
else
  PIDFILE_PID="$(cat "$MIRROR/$PIDFILE")"
  if [ "$PIDFILE_PID" != "$LIVE_PID" ]; then
    echo "Verify failed: pid file $PIDFILE_PID != listener $LIVE_PID" >&2
    VERIFY_OK=0
  fi
fi

SERVER_PIDS="$(mirror_server_pids || true)"
EXTRA=""
for pid in $SERVER_PIDS; do
  if [ "$pid" != "$LIVE_PID" ]; then
    EXTRA="$EXTRA $pid"
  fi
done
if [ -n "$EXTRA" ]; then
  echo "Verify failed: extra mirror server.js process(es):$EXTRA" >&2
  VERIFY_OK=0
fi

TRANSCRIPT_CODE="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/api/chats/x/transcript" 2>/dev/null || true)"
if [ "$TRANSCRIPT_CODE" = "404" ] || [ -z "$TRANSCRIPT_CODE" ]; then
  echo "Verify failed: transcript smoke returned ${TRANSCRIPT_CODE:-no response}" >&2
  VERIFY_OK=0
fi

if [ "$VERIFY_OK" -ne 1 ]; then
  echo "❌ Deploy verify failed. Backup is at: $BACKUP" >&2
  echo "Restore then restart manually with:" >&2
  echo "  cp -R \"$BACKUP/.\" \"$MIRROR/\"" >&2
  # Only carry the env var when a custom port was set; on a default deploy the bare
  # command keeps server.js writing server.pid (not server-3847.pid).
  if [ -n "${AGENT_DASHBOARD_PORT:-}" ]; then
    echo "  AGENT_DASHBOARD_PORT=\"$PORT\" node \"$MIRROR/start.js\"" >&2
  else
    echo "  node \"$MIRROR/start.js\"" >&2
  fi
  exit 1
fi

# A restart alone does not prove that a manual recovery installed the failed commit.
if [ -n "$DEPLOY_HEAD" ] && [ "$DEPLOY_HEAD" = "$(git -C "$REPO" rev-parse --verify HEAD 2>/dev/null)" ] &&
    git -C "$REPO" diff --quiet HEAD -- src bin files.whitelist; then
  printf '%s\n' "$DEPLOY_HEAD" > "$MIRROR/.verified-commit.tmp"
  mv "$MIRROR/.verified-commit.tmp" "$MIRROR/.verified-commit"
fi
prune_backups
SERVER_SUM="$(shasum "$REPO/src/server.js" | awk '{print $1}')"
echo "✅ Deploy complete. live pid: $LIVE_PID, src/server.js shasum: $SERVER_SUM"
