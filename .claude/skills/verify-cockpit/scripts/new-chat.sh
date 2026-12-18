#!/bin/sh
# Stand-in chat command: a recorded multi-question dialog (.sim) or a static pane that logs keys.
[ -f .sim ] && exec node "$(dirname "$0")/ask-sim.js"
[ -f .pane ] && cat .pane
if [ -f .keylog ]; then stty -icanon -echo min 1 2>/dev/null; exec dd bs=1 of=.keys 2>/dev/null; fi
exec /bin/cat
