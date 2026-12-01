#!/bin/bash
# OCSYNC-003 headed check (AC6). Builds the production image from this repo with
# the repo Dockerfile, boots it on an empty data volume with NO page request, and
# asserts the boot-start scheduler and the sync-opencode comboIssues.
#
#   bash tests/integration/ocsync-headed.sh [port]
#
# Requires: docker, curl. May reach opencode.ai (public read-only catalogue).
set -uo pipefail

PORT="${1:-20151}"
IMAGE="888router:ocsync-003-headed"
NAME="ocsync-003-headed"
VOLUME="ocsync-003-headed-data"
BASE="http://127.0.0.1:${PORT}"
PASSWORD="ocsync-headed-$$-$(date +%s)"
COOKIE="$(mktemp)"
FAIL=0
BOOT_WINDOW=60

pass() { echo "PASS — $*"; }
fail() { echo "FAIL — $*"; FAIL=1; }

cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker volume rm "$VOLUME" >/dev/null 2>&1 || true
  rm -f "$COOKIE"
}
trap cleanup EXIT

echo "# OCSYNC-003 headed check — $(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "# image=$IMAGE port=$PORT"

if ! docker build -t "$IMAGE" . ; then
  fail "docker build $IMAGE"
  exit 1
fi

docker rm -f "$NAME" >/dev/null 2>&1 || true
docker volume rm "$VOLUME" >/dev/null 2>&1 || true

if ! docker run -d --name "$NAME" -p "127.0.0.1:${PORT}:20128" \
  -e INITIAL_PASSWORD="$PASSWORD" -v "${VOLUME}:/app/data" "$IMAGE" >/dev/null; then
  fail "docker run $NAME"
  exit 1
fi
START_TS=$(date +%s)

# Wait for the HTTP server to answer at all. Any status counts: without a page
# request a fresh container answers 401 (requireLogin default), which is proof
# the server is up — `curl -f` would treat that as failure.
ready=0
for _ in $(seq 1 90); do
  CODE=$(curl -s -o /dev/null -w '%{http_code}' "${BASE}/api/settings" 2>/dev/null)
  if [ -n "$CODE" ] && [ "$CODE" != "000" ]; then ready=1; break; fi
  sleep 2
done
if [ "$ready" != "1" ]; then
  fail "server never answered /api/settings within 180 s"
  docker logs "$NAME" 2>&1 | tail -40
  exit 1
fi
pass "server answers /api/settings (HTTP ${CODE}, still no page request)"

# Login (an API call, not a page request) so the polling below is allowed.
LOGIN_CODE=$(curl -s -o /dev/null -w '%{http_code}' -c "$COOKIE" \
  -X POST "${BASE}/api/auth/login" -H "Content-Type: application/json" \
  -d "{\"password\":\"${PASSWORD}\"}")
if [ "$LOGIN_CODE" = "200" ]; then pass "login 200"; else fail "login HTTP ${LOGIN_CODE}"; fi

# AC6a: the scheduler must be started from boot, within the window, and without
# any page request. /api/settings and /api/auth/login are API calls only.
started=""
elapsed=0
while :; do
  STATUS=$(curl -s -b "$COOKIE" "${BASE}/api/settings" 2>/dev/null || echo '{}')
  STARTED=$(printf '%s' "$STATUS" | node -e '
    let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{
      try{const j=JSON.parse(d);process.stdout.write(String(j?.modelAutoSyncStatus?.started===true));}
      catch{process.stdout.write("false");}
    });' 2>/dev/null)
  elapsed=$(( $(date +%s) - START_TS ))
  if [ "$STARTED" = "true" ]; then started="yes"; break; fi
  if [ "$elapsed" -gt "$BOOT_WINDOW" ]; then break; fi
  sleep 2
done
if [ "$started" = "yes" ]; then
  pass "AC6: modelAutoSyncStatus.started === true ${elapsed}s after start, no page request"
else
  fail "AC6: scheduler not started within ${BOOT_WINDOW}s of boot"
  printf '%s\n' "$STATUS"
fi

# AC6b: two combos, each with a member the live catalogue no longer serves.
# Empty data volume ⇒ no credentials, so nothing is mutated by the sync itself.
create_combo() {
  local name="$1"; shift
  local models="$1"
  local code
  code=$(curl -s -o /dev/null -w '%{http_code}' -b "$COOKIE" -X POST "${BASE}/api/combos" \
    -H "Content-Type: application/json" \
    -d "{\"name\":\"${name}\",\"models\":${models},\"kind\":\"llm\"}")
  if [ "$code" = "201" ] || [ "$code" = "200" ]; then pass "created combo ${name} (HTTP ${code})"
  else fail "create combo ${name} HTTP ${code}"; fi
}
create_combo "hf-go"  '["ocg/hy4-flash-free","ocg/beam-free"]'
create_combo "hf-zen" '["oc/big-pickle","oc/glm-5.3-flash-free"]'

# AC4: snapshot combos before the sync, compare after.
combos_before=$(curl -fsS -b "$COOKIE" "${BASE}/api/combos" 2>/dev/null)

SYNC=$(curl -fsS -b "$COOKIE" -X POST "${BASE}/api/sync-opencode" 2>/dev/null || echo '{}')
printf '%s' "$SYNC" | head -c 2000; echo

# AC6c: both expected comboIssues present.
check_issue() {
  local combo="$1" member="$2"
  local found
  found=$(printf '%s' "$SYNC" | node -e '
    let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{
      try{
        const j=JSON.parse(d);const want=[process.argv[1],process.argv[2]];
        const hit=(j.comboIssues||[]).some(i=>i.combo===want[0]&&i.member===want[1]);
        process.stdout.write(hit?"yes":"no");
      }catch{process.stdout.write("no");}
    });' "$combo" "$member" 2>/dev/null)
  if [ "$found" = "yes" ]; then pass "AC6: comboIssues has ${combo}/${member}"
  else fail "AC6: comboIssues missing ${combo}/${member}"; fi
}
check_issue "hf-go" "ocg/hy4-flash-free"
check_issue "hf-zen" "oc/glm-5.3-flash-free"

# AC4: nothing deleted or changed automatically.
combos_after=$(curl -fsS -b "$COOKIE" "${BASE}/api/combos" 2>/dev/null)
if [ "$combos_before" = "$combos_after" ]; then pass "AC4: combos unchanged after sync"
else fail "AC4: combos changed after sync"; fi

if [ "$FAIL" -ne 0 ]; then
  echo "# RESULT: FAIL"
  docker logs "$NAME" 2>&1 | tail -40
  exit 1
fi
echo "# RESULT: PASS"
exit 0
