#!/usr/bin/env bash
# Smoke tests against a RUNNING bridge. No secrets are printed and none are read
# from the repository: the shared secret comes from the service env file.
#
#   bash test/e2e.sh [env-file]
#
# The four behavioural proofs (a real Diverge run, idempotency, the failure path,
# and restart recovery) need a live Paperclip and Diverge and are recorded in
# docs/EVIDENCE.md.
set -uo pipefail

ENV_FILE="${1:-$HOME/.config/paperclip-diverge-bridge/bridge.env}"
[[ -r "$ENV_FILE" ]] || { echo "FATAL: cannot read $ENV_FILE"; exit 1; }
set -a; . "$ENV_FILE"; set +a

BASE="http://${BRIDGE_LISTEN_HOST}:${BRIDGE_LISTEN_PORT}"
URL="$BASE${BRIDGE_PATH}"
pass=0; fail=0

check() { # name expected actual
  if [[ "$2" == "$3" ]]; then printf '  PASS  %-38s %s\n' "$1" "$3"; ((pass++))
  else printf '  FAIL  %-38s expected %s, got %s\n' "$1" "$2" "$3"; ((fail++)); fi
}

code() { curl -sS -o /dev/null -w '%{http_code}' --max-time 8 "$@"; }

echo "== smoke: $BASE =="
check "healthz" 200 "$(code "$BASE/healthz")"
check "HEAD probe (adapter Test Environment)" 204 "$(code -I "$URL")"
# A wake that cannot be authenticated: in `run` mode that means a run id Paperclip
# does not know; in `secret`/`both` mode the missing bearer already fails.
GHOST="$(cat /proc/sys/kernel/random/uuid 2>/dev/null || uuidgen)"
check "unauthenticated POST" 401 \
  "$(code -X POST -H 'Content-Type: application/json' \
        -d "{\"runId\":\"$GHOST\",\"agentId\":\"$GHOST\",\"context\":{\"taskId\":\"$GHOST\"}}" "$URL")"
check "malformed body with valid auth" 400 \
  "$(code -X POST -H "Authorization: Bearer ${BRIDGE_SHARED_SECRET}" \
        -H 'Content-Type: application/json' -d '{"runId":"x"}' "$URL")"
check "unknown path" 404 "$(code "$BASE/nope")"

echo
echo "passed: $pass  failed: $fail"
[[ "$fail" -eq 0 ]]
