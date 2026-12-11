# CLAUDE.md

이 저장소의 규칙은 **[AGENTS.md](AGENTS.md)** 에 있으며 Claude 도 동일하게 따릅니다. 충돌 시 AGENTS.md 가 우선합니다.
작업 시작 전 [docs/HANDOFF.md](docs/HANDOFF.md) 를 읽고, 종료 시 갱신하십시오.

## Claude 작업 시 핵심 요약

- 기존 `white2dental/white2-column` 저장소·예약 작업·카페24 홈페이지·기존 OpenAI 키/예산은 건드리지 않는다.
- 비밀정보 커밋 금지. `VITE_` 변수에는 공개 값만.
- 가짜 운영 데이터 금지, 미연동 기능은 "미연동"으로 표시.
- 유료 API 호출·예약 작업·실제 발행·운영 DB 변경은 관리자 지시가 있을 때만.
- 변경 후: `npm run check && npm run build` (DB 변경 시 `./scripts/test-db.sh`).

## 자주 쓰는 경로

| 경로 | 용도 |
|---|---|
| `src/modules/registry.ts` | 15개 모듈 정의(사이드바·라우팅·개발 현황) |
| `src/modules/overview/` | 종합 대시보드 |
| `src/modules/settings/` | 운영 설정·이력·복원 |
| `src/auth/` | 로그인, 관리자 승인 게이트 |
| `src/lib/env.ts` | 공개 환경변수 검증(비밀 키 차단) |
| `src/services/` | Supabase 호출 계층 |
| `supabase/migrations/` | DB 스키마·RLS·RPC |
| `supabase/tests/rls_test.sql` | 권한 테스트 |
| `netlify/functions/` | 서버 함수(비밀 환경변수 사용 위치) |
| `netlify/lib/devloop/` · `docs/DEV_AUTOMATION.md` | 개발 협업 자동화(Claude Code 실행기 브리지·독립 검수) |

## 로컬 DB 테스트

```bash
sudo service postgresql start
sudo -u postgres ./scripts/test-db.sh
```
