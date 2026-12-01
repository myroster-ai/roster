#!/usr/bin/env bash
#
# End-to-end check of the container image and compose.yaml, the way someone
# installing Roster would use them.
#
#   docker build -t roster:dev .
#   ROSTER_IMAGE=roster:dev scripts/smoke-test.sh
#
# It starts a throwaway copy of the whole stack under its own project name,
# with secrets generated on the spot, and removes it (volume included) on the
# way out. Nothing here touches an existing Roster install on the same machine.
#
# What it proves that unit tests cannot:
#   - the image starts, as a non-root user, with only what compose.yaml gives it
#   - `migrate` creates the schema and the gateway can then log in as its
#     least-privilege role, with a password the database really checks
#   - row-level security is in force for that role
#   - a token signs in; no token, a wrong token and a bare owner header do not
#   - a second `up` (which re-runs `migrate`) and a restart both come back healthy

set -euo pipefail

IMAGE="${ROSTER_IMAGE:?Set ROSTER_IMAGE to the image to test, e.g. roster:dev}"
PORT="${ROSTER_SMOKE_PORT:-18080}"
PROJECT="roster-smoke-$$"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BASE="http://127.0.0.1:${PORT}"

# `--env-file /dev/null`: a settings file sitting next to compose.yaml must not
# leak into this run. Every value comes from the exports below.
compose() {
  docker compose -p "$PROJECT" -f "$ROOT/compose.yaml" --env-file /dev/null "$@"
}

step() { printf '\n== %s\n' "$*"; }
fail() {
  printf '\nFAILED: %s\n' "$*" >&2
  printf '\n-- migrate log\n' >&2
  compose logs --no-color migrate 2>&1 | tail -n 20 >&2 || true
  printf '\n-- roster log\n' >&2
  compose logs --no-color roster 2>&1 | tail -n 40 >&2 || true
  exit 1
}

cleanup() { compose down --volumes --remove-orphans >/dev/null 2>&1 || true; }
trap cleanup EXIT

# ---------------------------------------------------------------------------
step "image basics"
user="$(docker image inspect "$IMAGE" --format '{{.Config.User}}')"
[ -n "$user" ] && [ "$user" != "root" ] && [ "$user" != "0" ] ||
  fail "the image runs as root (User=\"$user\")"
echo "runs as: $user"
echo "version: $(docker run --rm "$IMAGE" version)"
# The official MCP Registry accepts an image only when this label equals the
# name in server.json. Checked here because the unit tests never build the image.
registry_name="$(docker image inspect "$IMAGE" --format '{{index .Config.Labels "io.modelcontextprotocol.server.name"}}')"
[ "$registry_name" = "io.github.myroster-ai/roster" ] ||
  fail "MCP registry label is \"${registry_name}\", want io.github.myroster-ai/roster"
echo "registry label: $registry_name"

# ---------------------------------------------------------------------------
step "create a token"
created="$(docker run --rm "$IMAGE" token smoke)"
TOKEN="$(grep -oE 'rst_[A-Za-z0-9_-]{43}' <<<"$created" | head -n 1)"
ENTRY="$(grep -oE 'smoke:sha256:[0-9a-f]{64}' <<<"$created" | head -n 1)"
[ -n "$TOKEN" ] && [ -n "$ENTRY" ] || fail "the token command printed no token or no entry"
echo "token and entry printed"

# Assigned first and exported after: `export X="$(cmd)"` hides a failing `cmd`,
# and a failed openssl here would mean running the stack with empty secrets.
ROSTER_MASTER_KEY="$(openssl rand -base64 32)"
POSTGRES_PASSWORD="$(openssl rand -hex 32)"
ROSTER_APP_DB_PASSWORD="$(openssl rand -hex 32)"
ROSTER_REFRESHER_DB_PASSWORD="$(openssl rand -hex 32)"
export ROSTER_IMAGE="$IMAGE" ROSTER_PORT="$PORT" ROSTER_TOKENS="$ENTRY"
export ROSTER_MASTER_KEY POSTGRES_PASSWORD ROSTER_APP_DB_PASSWORD ROSTER_REFRESHER_DB_PASSWORD

# ---------------------------------------------------------------------------
step "docker compose up"
compose up -d --quiet-pull || fail "docker compose up failed"

wait_ready() {
  curl --silent --fail --output /dev/null \
    --retry 60 --retry-delay 1 --retry-connrefused --retry-all-errors \
    "$BASE/healthz" || fail "the gateway never answered on $BASE/healthz"
}
wait_ready
echo "gateway is answering"

migrate_log="$(compose logs --no-color migrate 2>&1)"
grep -q 'Schema: up to date' <<<"$migrate_log" || fail "migrate did not report the schema"
grep -q 'Role roster_app: can log in' <<<"$migrate_log" || fail "migrate did not enable roster_app"
grep -q 'Role roster_refresher: can log in' <<<"$migrate_log" ||
  fail "migrate did not enable roster_refresher"
echo "schema applied, both service roles enabled"

# ---------------------------------------------------------------------------
step "the database really checks the password"
# Otherwise the gateway's successful login below would prove nothing.
network="${PROJECT}_default"
wrong="$(docker run --rm --network "$network" \
  -e "ROSTER_MIGRATE_DATABASE_URL=postgres://roster_app:$(openssl rand -hex 32)@postgres:5432/roster" \
  "$IMAGE" migrate 2>&1 || true)"
grep -qi 'password authentication failed' <<<"$wrong" ||
  fail "a wrong database password was not refused: $wrong"
echo "wrong password refused"

# ---------------------------------------------------------------------------
step "least privilege"
roster_log="$(compose logs --no-color roster 2>&1)"
grep -q 'Postgres RLS ENFORCED for role "roster_app"' <<<"$roster_log" ||
  fail "row-level security is not reported as enforced for roster_app"
grep -q 'RLS is NOT enforced' <<<"$roster_log" && fail "the gateway reports RLS as not enforced"
echo "row-level security enforced for roster_app"

leaked=0
for secret in "$TOKEN" "$ROSTER_MASTER_KEY" "$POSTGRES_PASSWORD" \
  "$ROSTER_APP_DB_PASSWORD" "$ROSTER_REFRESHER_DB_PASSWORD"; do
  if grep -qF -- "$secret" <<<"$roster_log$migrate_log"; then leaked=1; fi
done
[ "$leaked" -eq 0 ] || fail "a secret appears in the container logs"
echo "no secret in the logs"

owner_in_gateway="$(docker inspect "$(compose ps -q roster)" \
  --format '{{range .Config.Env}}{{println .}}{{end}}' | grep -c 'roster_owner' || true)"
[ "$owner_in_gateway" -eq 0 ] || fail "the gateway container was given the database owner's login"
echo "the gateway does not hold the database owner's login"

# ---------------------------------------------------------------------------
step "sign-in"
INIT='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke-test","version":"0"}}}'
status() {
  curl --silent --output /dev/null --write-out '%{http_code}' \
    -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
    "$@" --data "$INIT" "$BASE/mcp"
}
[ "$(status)" = "401" ] || fail "a request with no token was not refused"
# Well-formed (rst_ plus 43 characters), and never configured.
[ "$(status -H "Authorization: Bearer rst_$(openssl rand -hex 22 | cut -c1-43)")" = "401" ] ||
  fail "a request with an unknown token was not refused"
[ "$(status -H 'x-roster-owner: 00000000-0000-4000-8000-000000000001')" = "401" ] ||
  fail "a bare owner header was accepted"
echo "no token, unknown token and bare owner header: all refused"

headers="$(mktemp)"
curl --silent --output /dev/null --dump-header "$headers" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -H "Authorization: Bearer $TOKEN" --data "$INIT" "$BASE/mcp"
grep -qE '^HTTP/[0-9.]+ 200' "$headers" || fail "the token was not accepted"
session="$(grep -i '^mcp-session-id:' "$headers" | awk '{print $2}' | tr -d '\r')"
rm -f "$headers"
[ -n "$session" ] || fail "no session was opened"
echo "token accepted, session opened"

call() {
  curl --silent \
    -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
    -H "Authorization: Bearer $TOKEN" -H "Mcp-Session-Id: $session" --data "$1" "$BASE/mcp"
}
call '{"jsonrpc":"2.0","method":"notifications/initialized"}' >/dev/null
tools="$(call '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}')"
grep -q '"roster_list_accounts"' <<<"$tools" || fail "tools/list did not include roster_list_accounts"

# Reads connected_accounts as roster_app, through row-level security.
accounts="$(call '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"roster_list_accounts","arguments":{}}}')"
grep -q '"isError":true' <<<"$accounts" && fail "listing accounts failed: $accounts"
grep -q '"result"' <<<"$accounts" || fail "listing accounts returned no result: $accounts"
echo "tools listed, accounts read from the database"

# ---------------------------------------------------------------------------
step "upgrade path and restart"
compose up -d --quiet-pull || fail "a second docker compose up failed"
wait_ready
compose restart roster >/dev/null || fail "restart failed"
wait_ready
[ "$(status -H "Authorization: Bearer $TOKEN")" = "200" ] || fail "the token stopped working after a restart"
echo "second up and restart: healthy, token still accepted"

step "container health check"
id="$(compose ps -q roster)"
health=""
for _ in $(seq 1 45); do
  health="$(docker inspect "$id" --format '{{.State.Health.Status}}')"
  [ "$health" = "healthy" ] && break
  sleep 1
done
[ "$health" = "healthy" ] || fail "the container health check never reported healthy (last: $health)"
echo "container reports healthy"

printf '\nAll smoke checks passed for %s.\n' "$IMAGE"
