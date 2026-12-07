#!/usr/bin/env bash
# Phase 2-B 워커 모의 E2E: 임시 로컬 DB 생성 → 스텁·전체 마이그레이션 적용 → 실제 워커 엔진으로 흐름 검증 → DB 삭제
# 실제 AI API 호출·유료 비용·운영 DB 접속 없음.
# 사용: root 로 실행 시 psql 은 postgres 사용자로 실행됩니다 (sudo service postgresql start 선행)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DB="${W2_E2E_DB:-w2_ai_marketing_e2e}"
if [ "$(id -u)" = "0" ]; then RUN=(su postgres -c); export W2_E2E_SU=1; else RUN=(sh -c); fi
"${RUN[@]}" "dropdb --if-exists $DB && createdb $DB"
"${RUN[@]}" "psql -q -v ON_ERROR_STOP=1 -d $DB" < "$ROOT/supabase/tests/local_supabase_stub.sql"
for f in "$ROOT"/supabase/migrations/*.sql; do
  "${RUN[@]}" "psql -q -v ON_ERROR_STOP=1 -d $DB" < "$f"
done
cleanup() { "${RUN[@]}" "dropdb --if-exists $DB" || true; }
trap cleanup EXIT
cd "$ROOT"
W2_E2E_DB="$DB" npx vitest run --config vitest.e2e.config.ts "$@"
