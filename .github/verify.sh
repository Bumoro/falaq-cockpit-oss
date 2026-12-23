set -eu
uname -a
node -v
tmux -V
id
test "$(id -u)" -ne 0
/bin/dash -c 'ulimit -Sp'
export CK_TEST_SKIP_PORT_CLEANUP=1
export LANG=C.UTF-8
tools=$(mktemp -d)
npm install --ignore-scripts --prefix "$tools" --no-audit --no-fund @openai/codex@0.177.4
export CKV_CODEX="$tools/node_modules/.bin/codex"
"$CKV_CODEX" --version
chmod +x .claude/skills/verify-cockpit/scripts/ckv
fail=0
bash run-tests.sh '--test-name-pattern=warm-up.with.mixed.capture.latency' test/server-pending-async.test.js || fail=1
CK_NODE_PATH="$tools/missing" CK_SETTINGS_FILE="$tools/unused" CK_MIRROR_DIR="$tools/unused" CK_REPO="$tools/unused" AGENT_DASHBOARD_PORT=1 bash run-tests.sh test/install-hooks.test.js || fail=1
python3 .github/retry.py || fail=1
python3 .github/probe.py 35 || fail=1
bash run-tests.sh '--test-name-pattern=slow.final.capture|one.millisecond.remaining|final.captures.failing|retry.guard.*replaces|real.stuck.pane.forever|banner.prose.matching|permanently.ignored.Enter' test/chats-codex-first-enter.test.js test/chats-first-prompt-recheck.test.js || fail=1
bash run-tests.sh test/pane-segments.test.js test/phase5b-shape-compat.test.js test/server-chats-input.test.js || fail=1
bash run-tests.sh test/updater.test.js test/ck-more.test.js test/codex-rollout.test.js test/input-policy.test.js test/start-portcheck.test.js test/server-update.test.js test/server-hermes-codex.test.js || fail=1
bash run-tests.sh '--test-name-pattern=Codex.submits|startup.queue|chat.shells|resume.refuses' test/chats-resume.test.js test/chats-codex-first-enter.test.js || fail=1
exit "$fail"
