#!/usr/bin/env bash
# INSTALL ARTIFACT. Claude runs ON THE MINI after cockpit_events + skill patch deploy.
# Not executed during Phase 5a. Target must be the operator's verified Telegram chat ID.
set -euo pipefail
export HERMES_HOME="${HERMES_HOME:-/Users/Shared/falaq/hermes}"
: "${COCKPIT_DELIVERY_ADAPTER_READY:?Wire cockpit-watch-delivery.py to confirmed Telegram delivery and suppress duplicate auto-delivery first}"
: "${COCKPIT_TELEGRAM_CHAT_ID:?Set the verified Telegram chat ID; no guessing}"
[[ "$COCKPIT_TELEGRAM_CHAT_ID" =~ ^-?[0-9]+$ ]] || { echo "Invalid Telegram chat ID" >&2; exit 1; }
hermes_bin="${HERMES_BIN:-$HOME/.local/bin/hermes}"
# Deploy the script into $HERMES_HOME/scripts first (Hermes enforces this root).
: "${COCKPIT_WATCH_TOKEN_FILE:?Provision a dedicated hermes-watch token file, mode 0600}"
[[ -f "$HERMES_HOME/scripts/cockpit-watch-delivery.py" ]] || { echo "Install script first" >&2; exit 1; }
# Persist validated settings beside the deployed script; cron need not inherit this shell.
COCKPIT_WATCH_TOKEN_FILE="$COCKPIT_WATCH_TOKEN_FILE" \
COCKPIT_TELEGRAM_CHAT_ID="$COCKPIT_TELEGRAM_CHAT_ID" HERMES_BIN="$hermes_bin" \
  "${HERMES_PYTHON:-python3}" "$HERMES_HOME/scripts/cockpit-watch-delivery.py" --write-config
# Check cron list first; edit/resume an existing job instead of creating a duplicate.
exec "$hermes_bin" cron create 'every 3m' --name cockpit-watch \
  --no-agent --script cockpit-watch-delivery.py --deliver local --failure-deliver local
