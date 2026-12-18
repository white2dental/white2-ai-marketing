#!/usr/bin/env bash
# /publishing 실제 HTTP 계약 시험: 로컬 PostgreSQL + 로컬 PostgREST(고정 버전·sha256)에 서비스 listPublishQueue 를 역할별 호출.
# 운영 DB·키 미사용. 접속 암호·JWT 서명값은 실행마다 임의 생성 후 폐기. 사용: sudo 가능한 사용자로 ./scripts/test-postgrest.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; DB=w2_pgrst_test; R=w2_pgrst_auth; V=v12.2.3; PORT=3901
SHA=9f71269e61ac3a940281e93ff415760f5957e430e475ba4c3889f3ede7d5527c
T="$(mktemp -d)"; PID=
sql() { sudo -u postgres env PGOPTIONS='-c client_min_messages=warning' psql -q -v ON_ERROR_STOP=1 -o /dev/null "$@"; }
cleanup() { [ -n "$PID" ] && kill "$PID" 2>/dev/null; sudo -u postgres dropdb --if-exists $DB; sql -d postgres -c "drop role if exists $R"; rm -rf "$T"; }
trap cleanup EXIT
curl -fsSL -o "$T/p.tar.xz" "https://github.com/PostgREST/postgrest/releases/download/$V/postgrest-$V-linux-static-x64.tar.xz"
echo "$SHA  $T/p.tar.xz" | sha256sum -c --quiet -
tar -xJf "$T/p.tar.xz" -C "$T"
sudo -u postgres dropdb --if-exists $DB; sudo -u postgres createdb $DB
cd "$ROOT"
for f in supabase/tests/local_supabase_stub.sql supabase/migrations/*.sql supabase/tests/{rls_test,studio_test,publishing_pgrst_fixture}.sql; do
  sql -d $DB < "$f"
done
PW="$(openssl rand -hex 16)"; export PGRST_JWT_SECRET="$(openssl rand -hex 32)"
sql -d $DB -c "drop role if exists $R" -c "create role $R login noinherit password '$PW'" -c "grant anon, authenticated to $R"
PGRST_DB_URI="postgres://$R:$PW@127.0.0.1:5432/$DB" PGRST_DB_SCHEMAS=public PGRST_DB_ANON_ROLE=anon PGRST_SERVER_PORT=$PORT \
  "$T/postgrest" > "$T/log" 2>&1 & PID=$!
for _ in $(seq 30); do curl -fs "http://127.0.0.1:$PORT/" > /dev/null && break; sleep 1; done
PGRST_URL="http://127.0.0.1:$PORT" npx vitest run tests/publishing.pgrst.test.ts || { cat "$T/log"; exit 1; }
