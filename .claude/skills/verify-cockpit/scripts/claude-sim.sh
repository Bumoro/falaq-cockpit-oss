#!/bin/sh
# Chat command for drive-phone-laptop.js: a recorded multi-question dialog (.sim) or the Claude stand-in.
[ -f .sim ] && exec node "$(dirname "$0")/ask-sim.js"
exec node "$(dirname "$0")/claude-sim.js"
