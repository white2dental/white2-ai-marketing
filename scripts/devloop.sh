#!/usr/bin/env bash
# 개발 협업 자동화 실행기(Claude Code 클라우드 세션)용 브리지 호출 도구
#   사용: scripts/devloop.sh <action> '<args JSON>'
#   action: preflight | get_task | claim | progress | submit | fail | message
# 인증 헤더는 넣지 않는다: 클라우드 환경의 "네트워크 비밀"이 운영 사이트로 가는 요청에 프록시에서 붙인다(세션은 값을 모름).
# 로컬 시험에서만 DEVLOOP_TEST_TOKEN 으로 직접 붙일 수 있다(운영 세션에는 설정하지 않음).
set -euo pipefail
ACTION="${1:?action required}"
ARGS="${2:-{\}}"
URL="${DEVLOOP_API_URL:-https://white2-ai-marketing.netlify.app/api/devloop}"
case "$ACTION" in preflight|get_task|claim|progress|submit|fail|message) ;; *) echo '{"ok":false,"error":"ACTION_NOT_ALLOWED"}'; exit 2 ;; esac
case "$URL" in https://*|http://127.0.0.1:*|http://localhost:*) ;; *) echo '{"ok":false,"error":"URL_NOT_ALLOWED"}'; exit 2 ;; esac
BODY=$(node -e 'const [a,s]=process.argv.slice(1);let x;try{x=JSON.parse(s)}catch{console.error("args must be JSON");process.exit(2)}process.stdout.write(JSON.stringify({action:a,args:x}))' "$ACTION" "$ARGS")
HDR=()
if [ -n "${DEVLOOP_TEST_TOKEN:-}" ]; then HDR=(-H "authorization: Bearer ${DEVLOOP_TEST_TOKEN}"); fi
# DEVLOOP_HTTP_STATUS=1: stderr 끝에 HTTP 상태 추가, .curlrc(재시도 등) 무시(-q 는 첫 인자)
OPT=()
if [ "${DEVLOOP_HTTP_STATUS:-}" = 1 ]; then OPT=(-q -w '%{stderr}\nHTTP_STATUS=%{http_code}\n'); fi
curl "${OPT[@]}" -sS --max-time 30 -X POST "$URL" -H 'content-type: application/json' "${HDR[@]}" --data-binary "$BODY"
echo
