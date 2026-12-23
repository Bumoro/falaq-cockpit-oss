set -eu
uname -a
node -v
tmux -V
id
test "$(id -u)" -ne 0
/bin/dash -c 'ulimit -Sp'
export CK_TEST_SKIP_PORT_CLEANUP=1
bash run-tests.sh test/updater.test.js test/ck-more.test.js test/codex-rollout.test.js test/chats-resume.test.js test/input-policy.test.js test/start-portcheck.test.js
