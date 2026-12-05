#!/usr/bin/env bash
#
# Deploy aformulationoftruth.com: check the schema, fast-forward, restart, verify.
#
#   cd /var/www/aformulationoftruth && bash scripts/deploy.sh
#
# Until this file existed, a deploy was `git pull --ff-only` and a restart by
# hand, and nothing compared the database with the migrations. That is how
# 015_pdf_delivery_queue.sql was skipped while 016-018 were applied, and PDF
# copies failed silently for over a week with /api/health reporting ok.
#
# Order matters, and is the point of the script:
#
#   1. fetch, and refuse anything that is not a fast-forward
#   2. run scripts/check-schema.ts FROM THE INCOMING COMMIT, exported to a
#      temporary directory, against the live database. The check reads the
#      migrations next to itself, so this tests the database against the code
#      about to ship -- before a single file in the live tree changes.
#   3. only on a clean check, fast-forward the live tree
#   4. restart (Fresh fixes its routes and static-file map at boot, so a pull
#      without a restart serves the old code, or truncated bodies)
#   5. require a complete HTTP 200 with confirmed health and schema readiness.
#      Fresh can send 200 and then abort the body, so the status alone is not enough.
#
# A failed check in step 2 leaves the live tree exactly as it was. Had the check
# run after the pull instead, the service would keep running old code over a new
# tree, and the next crash-restart (Restart=always) would boot the new code
# against a database that lacks what it needs.
#
# Nothing here prints DATABASE_URL or reads rows; check-schema.ts prints only
# table, column and file names. See CLAUDE.md, zero-logging.

set -euo pipefail

APP_DIR="${APP_DIR:-/var/www/aformulationoftruth}"
BRANCH="${BRANCH:-production}"
SERVICE="${SERVICE:-aformulationoftruth-fresh.service}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:7268/api/health}"

cd "$APP_DIR"

for tool in curl jq; do
  if ! command -v "$tool" >/dev/null; then
    echo "[deploy] $tool is required to verify readiness. Nothing was changed." >&2
    exit 1
  fi
done
if [ ! -r /proc/uptime ]; then
  echo "[deploy] /proc/uptime is required to time the readiness poll. Nothing was changed." >&2
  exit 1
fi

if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "[deploy] tracked files are modified in $APP_DIR; refusing to deploy over them" >&2
  exit 1
fi

# FETCH_HEAD, not origin/$BRANCH: a clone whose fetch refspec does not map
# $BRANCH would leave that ref stale, and a BRANCH override would then deploy
# whatever the ref last held.
git fetch --quiet origin "$BRANCH"
current="$(git rev-parse HEAD)"
incoming="$(git rev-parse FETCH_HEAD)"

# Already current is NOT an early exit. A run that fast-forwarded and then
# failed at the restart or the health check must be rerunnable, and a rerun
# that stopped here would report success without checking anything. So the
# check, restart and health poll always run; only the merge is skipped.
if [ "$current" = "$incoming" ]; then
  echo "[deploy] already at ${incoming:0:7}; verifying schema, restarting, checking health"
elif ! git merge-base --is-ancestor "$current" "$incoming"; then
  echo "[deploy] $BRANCH at origin is not a fast-forward of ${current:0:7}; refusing" >&2
  exit 1
else
  echo "[deploy] ${current:0:7} -> ${incoming:0:7}"
fi

staged="$(mktemp -d)"
trap 'rm -rf "$staged"' EXIT
git archive "$incoming" | tar -x -C "$staged"

# cwd stays $APP_DIR so the check loads the live .env; the script, its
# migrations and its import map all come from the incoming commit.
set +e
deno run --allow-net --allow-env --allow-read --config "$staged/deno.json" "$staged/scripts/check-schema.ts"
check=$?
set -e
case "$check" in
  0) ;;
  1)
    echo "[deploy] schema drift: apply the migrations named above as the admin role, then rerun. Nothing was changed." >&2
    exit 1
    ;;
  *)
    echo "[deploy] schema check could not run (status $check). Nothing was changed." >&2
    exit 1
    ;;
esac

health_body="$(mktemp "$staged/.deploy-health.XXXXXX")"

rollback_hint() {
  if [ "$current" != "$incoming" ]; then
    printf '[deploy] manual code rollback (verify the prior revision and schema first): git -C %q reset --hard %q && sudo systemctl restart %q\n' \
      "$APP_DIR" "$current" "$SERVICE" >&2
  else
    echo "[deploy] no revision changed on this run. Use the previous known-good revision from the original deployment record if a code rollback is needed." >&2
  fi
}

if [ "$current" != "$incoming" ]; then
  git merge --ff-only --quiet "$incoming"
fi
if ! sudo systemctl restart "$SERVICE"; then
  echo "[deploy] restart of $SERVICE failed at ${incoming:0:7}." >&2
  rollback_hint
  exit 1
fi

# Linux monotonic uptime is not affected by wall-clock corrections. Use its
# centisecond resolution so both sleep and curl can be clipped to the deadline.
uptime_cs() {
  local uptime
  read -r uptime _ </proc/uptime
  printf '%s\n' "$((10#${uptime%.*} * 100 + 10#${uptime#*.}))"
}

budget_cs=6000
interval_cs=200
request_cs=500
deadline=$(( $(uptime_cs) + budget_cs ))
last_result='no probe completed'
while (( (remaining = deadline - $(uptime_cs)) > 0 )); do
  delay=$(( remaining < interval_cs ? remaining : interval_cs ))
  printf -v seconds '%d.%02d' "$((delay / 100))" "$((delay % 100))"
  sleep "$seconds"

  remaining=$(( deadline - $(uptime_cs) ))
  (( remaining > 0 )) || break
  limit=$(( remaining < request_cs ? remaining : request_cs ))
  printf -v seconds '%d.%02d' "$((limit / 100))" "$((limit % 100))"
  # Disable .curlrc, keep the HTTP code separate, and discard failed transfers.
  if http_code="$(curl -q --silent --show-error --max-time "$seconds" \
    --output "$health_body" --write-out '%{http_code}' -- "$HEALTH_URL" 2>/dev/null)"; then
    if ! readiness="$(jq -ers '
      select(length == 1) | .[0] | objects |
      if .status == "ok" and .schema == "ok" then "body reports ready"
      elif .schema == "drift" then "schema drift"
      elif .schema == "unknown" then "schema unknown"
      else "readiness not confirmed" end
    ' "$health_body" 2>/dev/null)"; then
      readiness='invalid health JSON'
    fi
    last_result="HTTP $http_code ($readiness)"
    if [ "$http_code" = 200 ] && [ "$readiness" = 'body reports ready' ] &&
      (( $(uptime_cs) < deadline )); then
      echo "[deploy] ${incoming:0:7} is live and healthy"
      exit 0
    fi
  else
    last_result="curl exit $?"
  fi
done

echo "[deploy] ${incoming:0:7} is not ready after $((budget_cs / 100)) s at $HEALTH_URL ($last_result)." >&2
rollback_hint
exit 1
