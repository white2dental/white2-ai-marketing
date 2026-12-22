#!/usr/bin/env bash
# 로컬 PostgreSQL(16+)에 임시 DB를 만들어 마이그레이션과 RLS 테스트를 실행합니다.
# 실제 Supabase 프로젝트에는 접속하지 않습니다.
# 사용: PGUSER=postgres ./scripts/test-db.sh   (sudo -u postgres 로 실행해도 됨)
set -euo pipefail
DB="${TEST_DB_NAME:-w2_ai_marketing_test}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
dropdb --if-exists "$DB"
createdb "$DB"
psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$ROOT/supabase/tests/local_supabase_stub.sql"
for f in "$ROOT"/supabase/migrations/*.sql; do
  echo "apply: $(basename "$f")"
  psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$f"
done
echo "test: devloop_reserve_key_test (일회용 DB)"
RK="${DB}_$$_${RANDOM}_reserve_key"
createdb -T "$DB" "$RK"  # 이름이 이미 있으면 여기서 중단(아래 정리 미등록)
trap 'dropdb --force "$RK"' EXIT
psql -q -v ON_ERROR_STOP=1 -d "$RK" -f "$ROOT/supabase/tests/devloop_reserve_key_test.sql" 2>&1 | grep -E "NOTICE|PASSED|ERROR|FAIL"
psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$ROOT/supabase/tests/image_price_admin_test.sql" | grep PASSED
for t in rls_test collab_test collab_auto_test collab_sched_test studio_test devloop_test image_job_test image_proof_test image_cost_rpc_test image_cost_test studio_test_brief_test; do
  echo "test: $t"
  psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$ROOT/supabase/tests/$t.sql" 2>&1 | grep -E "NOTICE|PASSED|ERROR|FAIL"
done
dropdb "$DB"; createdb "$DB"
for f in "$ROOT"/supabase/{tests/local_supabase_stub,migrations/202612{0,1[0-6]}*,tests/image_cost_test}.sql; do psql -q -v ON_ERROR_STOP=1 -v base_rollback=1 -d "$DB" -f "$f"; done
dropdb "$DB"
