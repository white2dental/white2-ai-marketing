#!/usr/bin/env bash
# 개발 협업 자동화 실행기(Claude Code 클라우드 세션)용 브리지 호출 도구
#   사용: scripts/devloop.sh <action> '<args JSON>'
#   action: preflight | get_task | claim | progress | submit | fail | message
#   로컬 전용: recover '{"task_id":"..","dispatch_id":".."}' — 같은 세션에서 claim 출력이 잘렸을 때 run_id·branch 복구(서버 호출 없음)
# 인증 헤더는 넣지 않는다: 클라우드 환경의 "네트워크 비밀"이 운영 사이트로 가는 요청에 프록시에서 붙인다(세션은 값을 모름).
# 로컬 시험에서만 DEVLOOP_TEST_TOKEN 으로 직접 붙일 수 있다(운영 세션에는 설정하지 않음).
set -euo pipefail
ACTION="${1:?action required}"
ARGS="${2:-{\}}"
URL="${DEVLOOP_API_URL:-https://white2-ai-marketing.netlify.app/api/devloop}"
RUN_TOOL="$(dirname "${BASH_SOURCE[0]}")/devloop-run.mjs"
if [ "$ACTION" = recover ]; then exec node "$RUN_TOOL" recover "$ARGS"; fi
case "$ACTION" in preflight|get_task|claim|progress|submit|fail|message) ;; *) echo '{"ok":false,"error":"ACTION_NOT_ALLOWED"}'; exit 2 ;; esac
case "$URL" in https://*|http://127.0.0.1:*|http://localhost:*) ;; *) echo '{"ok":false,"error":"URL_NOT_ALLOWED"}'; exit 2 ;; esac
BODY=$(node -e 'const [a,s]=process.argv.slice(1);let x;try{x=JSON.parse(s)}catch{console.error("args must be JSON");process.exit(2)}process.stdout.write(JSON.stringify({action:a,args:x}))' "$ACTION" "$ARGS")
HDR=()
if [ -n "${DEVLOOP_TEST_TOKEN:-}" ]; then HDR=(-H "authorization: Bearer ${DEVLOOP_TEST_TOKEN}"); fi
# claim 은 보내기 전에 이 세션의 이전 기록을 폐기하고 새 세대를 받는다(거부·통신 실패·중단·늦은 응답 뒤에는 복구되지 않음).
GEN=''
if [ "$ACTION" = claim ]; then GEN=$(node "$RUN_TOOL" begin) || GEN=''; fi
# 출력보다 먼저 최소 식별자를 보존한다(출력이 잘려도 복구 가능). 끝의 x 는 응답의 줄바꿈 보존용.
RESP=$(RC=0; curl -sS --max-time 30 -X POST "$URL" -H 'content-type: application/json' "${HDR[@]}" --data-binary "$BODY" || RC=$?; printf x; exit "$RC") || { RC=$?; printf '%s' "${RESP%x}"; exit "$RC"; }
RESP=${RESP%x}
printf '%s' "$RESP" | node "$RUN_TOOL" after "$ACTION" "$ARGS" "$GEN" || true
printf '%s\n' "$RESP"
