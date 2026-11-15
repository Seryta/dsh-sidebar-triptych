#!/usr/bin/env bash
# test-browser.sh — run the plugin test harness with paired browser recycling.
#
# Every chromium this script starts must be gone (and its profile removed) when
# the script exits, whatever the exit path: normal finish, failure, Ctrl-C, kill.
# The harness itself cleans up in `finally`; this wrapper is the outer trap for
# the cases the JS cannot handle (SIGKILL, crash before finally).
#
#   scripts/test-browser.sh            # host + DOM assertions
#   scripts/test-browser.sh --no-dom   # host-side only (no chromium needed)
#   TP_REPORT=out.json scripts/test-browser.sh
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROFILE_GLOB='/tmp/dsh-tp-cr-*'
LOG_DIR="${TMPDIR:-/tmp}/dsh-tp-test"

reap() {
  local pids
  pids="$(pgrep -f "$PROFILE_GLOB" 2>/dev/null || true)"
  if [ -n "$pids" ]; then
    echo "· recycling stray chromium: $(echo "$pids" | tr '\n' ' ')" >&2
    # shellcheck disable=SC2086
    kill -9 $pids 2>/dev/null || true
  fi
  rm -rf $PROFILE_GLOB 2>/dev/null || true
}

trap reap EXIT INT TERM

if [ "${1:-}" != "--no-dom" ]; then
  if ! command -v chromium >/dev/null 2>&1; then
    echo "✗ chromium not found on PATH; run with --no-dom for host-only assertions" >&2
    exit 2
  fi
fi

mkdir -p "$LOG_DIR"
node "$ROOT/test/harness/run.mjs" "$@"
status=$?

# Report what actually happened on disk, not just "the script finished".
left="$(ls -d $PROFILE_GLOB 2>/dev/null | wc -l | tr -d ' ')"
procs="$(pgrep -fc "$PROFILE_GLOB" 2>/dev/null || true)"
echo "· browser recycling: leftover profiles=${left} leftover processes=${procs:-0}" >&2
exit "$status"
