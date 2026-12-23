# SECURITY — 인증·권한·비밀정보

## 1. 원칙

1. 인증 전에는 내부 데이터를 조회하지 않는다 (UI 게이트 + DB RLS 이중 방어).
2. 관리자가 승인한 계정(`admin_users.is_active = true`)만 데이터에 접근한다. 공개 회원가입은 비활성화한다.
3. 모든 내부 테이블에 RLS 를 적용하고, 필요한 권한만 `authenticated` 에 명시적으로 GRANT 한다. `anon` 은 무권한.
4. 브라우저에는 Supabase **공개 키(anon/publishable)** 만 둔다. service_role 키와 AI API 키는 Netlify Functions 서버 환경변수에서만 사용한다.
5. 비밀번호·API 키를 GitHub 에 커밋하지 않는다.
6. 이번 단계에서 환자 개인정보·CRM 데이터를 수집하지 않는다.

## 2. 계층별 방어

| 계층 | 조치 |
|---|---|
| 빌드/환경 | `lib/env.ts`: URL·키 누락 시 전체 차단. `service_role` JWT 또는 `sb_secret_` 키 감지 시 **치명적 차단** (키 교체 안내) |
| 클라이언트 | `AccessGate`: 세션 + `get_my_admin_profile()` 결과가 활성 관리자일 때만 내부 페이지 렌더링 |
| 로그인 | 계정 존재 여부를 노출하지 않는 일반 오류 메시지 |
| DB | RLS + 역할 rank 기반 정책, 민감 변경은 definer RPC 내부에서 역할 재검사, 감사 로그 |
| 함수 | 함수의 기본 PUBLIC EXECUTE 제거, 필요한 함수만 `authenticated` 에 부여 |
| 서버 함수 | `/api/system-status`: Bearer 토큰 필수 → 사용자 토큰으로 Supabase 에서 관리자 확인 → 환경변수 **설정 여부(boolean)만** 반환, `no-store` |
| HTTP 헤더 | CSP(`connect-src` 는 self + `*.supabase.co`), X-Frame-Options DENY, nosniff, HSTS, Referrer-Policy, Permissions-Policy, `noindex` |
| 저장소 | `.gitignore` 로 `.env*` 차단, `npm run check:secrets` 로 키 패턴·번들 내 서버 전용 변수명/ service_role JWT 탐지 |

## 3. 역할 권한

| 역할 | 조회 | 콘텐츠·작업·검수·시장 작성 | 승인 결정, AI 플랫폼/에이전트/연동 변경 | 설정 변경 | 감사 로그 조회 |
|---|---|---|---|---|---|
| viewer | O | X | X | X | X |
| editor | O | O | X | X | X |
| admin | O | O | O | min_role=admin 설정 | O |
| owner | O | O | O | 전체 (예산·자동화 포함) | O |

관리자 계정 승인·역할 변경은 Phase 1 에서는 Supabase SQL Editor(프로젝트 소유자)에서만 수행합니다(`supabase/snippets/bootstrap_owner.sql`). Phase 2 에서 owner 전용 RPC/화면을 추가합니다.

## 4. Supabase 에서 관리자가 확인할 보안 설정

- [ ] Authentication → Sign In / Providers → **Allow new users to sign up: OFF**
- [ ] Email provider 만 사용 (필요 없는 OAuth 비활성)
- [ ] 관리자 계정은 Dashboard → Authentication → Users → **Add user (Create new user)** 로 생성 후 `admin_users` 등록
- [ ] Authentication → URL Configuration → Site URL 을 Netlify 도메인으로
- [ ] Project Settings → Data API → Exposed schemas 에 `public` (기본)만, **`private` 노출 금지**
- [ ] "Automatically expose new tables" 비활성 상태 유지 (현재 비활성으로 설정됨)
- [ ] "신규 테이블 자동 RLS 활성화" 설정 확인 (마이그레이션은 이 설정과 무관하게 모든 테이블에 RLS 를 명시 적용)
- [ ] Database → Advisors(Security) 실행 후 경고 확인
- [ ] 비밀번호 정책(최소 길이)과 가능하면 MFA 활성화 검토

## 5. 비밀정보 취급

| 변수 | 위치 | 브라우저 노출 |
|---|---|---|
| `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` | Netlify 환경변수 (Builds 범위 포함) | 예 (공개 값) |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY` | Netlify 환경변수 (Functions 범위) | 아니오 |
| `SUPABASE_SERVICE_ROLE_KEY` | Netlify 환경변수 (Functions 범위만), Phase 2 부터 | **절대 금지** |
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` | Netlify 환경변수 (Functions 범위만), Phase 2 부터. 기존 전문칼럼과 **별도 키** | **절대 금지** |

키가 노출되었다고 의심되면: 즉시 공급사 콘솔에서 키 폐기(rotate) → Netlify 환경변수 교체 → 재배포 → `audit_logs` 및 공급사 사용 내역 확인.

## 6. 특권 함수 검토 (Security Advisor 대응, Phase 2-A)

Security Advisor 의 "SECURITY DEFINER" 경고는 "함수가 소유자 권한으로 실행된다"는 알림이며, 그 자체가 취약점은 아니다.
경고를 없애기 위해 인증·권한 구조를 바꾸지 않고, 함수별로 필요성을 검토했다.

| 함수 | 결정 | 근거 |
|---|---|---|
| `get_my_admin_profile()` | **INVOKER 로 전환** | 본인 행 조회는 RLS(`admin_users_select`: 본인 행)로 충분 → 권한 상승 불필요. 비활성 계정도 자기 상태를 볼 수 있도록 `roles` 조회 정책을 로그인 사용자 전체로 완화(역할 정의는 민감정보 아님) |
| `update_setting(...)` | **DEFINER 유지** + 값 검증 추가 | 브라우저는 `system_settings` 쓰기 권한이 없음(최소 권한). 함수 내부에서 `auth.uid()` 필수 → 설정별 `min_role` 재검사 → 낙관적 잠금(40001) → 이력·감사 기록. `search_path=''`, anon 실행 불가. 신규 `private.validate_setting` 으로 범위·허용값 검사 |
| `restore_setting(...)` | **DEFINER 유지** (변경 없음) | 위와 동일한 사용자 식별·역할·버전 검사. 복원 값은 이력 테이블의 기존 값만 사용 |
| `collab_*` (관리자 화면) | DEFINER + 역할 검사 | `private.collab_require(role)`: 미로그인/미승인/비활성/역할 부족 시 42501. 모든 변경 `audit_logs` 기록 |
| `agent_*` (에이전트) | DEFINER, **service_role·소유자만 실행** | authenticated/anon 실행 권한 없음(테스트로 확인). 비활성 에이전트는 모든 호출 거부 |
| `collab_list_tasks / summary / get_task` | INVOKER | RLS 적용 + 승인 관리자 검사 |

최소 권한 변경: `work_tasks`, `task_messages`, `approvals` 의 브라우저 직접 INSERT/UPDATE 권한과 정책을 제거 — 등록·수정은 감사 로그가 남는 함수로만 가능.

### Phase 2-B 갱신 — Advisor 경고 10건 해소 방식 (`20261209000100_collab_automation.sql`)

2-A 에서 DEFINER 로 남긴 관리자 함수 10개(`collab_*` 쓰기 8개, `update_setting`, `restore_setting`)는 Advisor 0029
("로그인 사용자가 실행 가능한 public SECURITY DEFINER 함수") 경고 대상이었다. **인증·권한 검사는 그대로 두고** 다음과 같이 바꿨다.

- 함수 본체를 `alter function ... set schema private` 로 노출되지 않는 `private` 스키마로 이동 (본문·권한 검사·감사 기록 동일)
- `public` 에는 같은 이름·인자의 **SECURITY INVOKER** SQL 래퍼만 둔다 → 화면 코드 변경 없음
- 래퍼는 호출자 권한으로 실행되므로 `auth.uid()`·`collab_require`·`min_role` 검사가 그대로 적용됨 (테스트로 확인: 미승인·비활성·역할 부족 차단 유지)
- 결과: authenticated 가 실행 가능한 public DEFINER 함수 0개. 확인 SQL `supabase/snippets/check_collab_automation.sql`
- 경고 제거만을 위한 우회(검사 삭제, RLS 해제, anon 허용 등)는 하지 않았다.

### 에이전트 신원 서버 검증 (Phase 2-B)
- 에이전트별 전용 토큰 `w2a_…`(256비트 난수). DB 에는 SHA-256 해시만 저장, 원문은 발급 화면에서 1회만 표시. 에이전트당 활성 토큰 최대 2개(교체용), 만료일 필수.
- 외부 AI 는 `POST /api/agent`(Netlify 함수)로만 호출 → 서버가 `svc_agent_call` 로 토큰 검증 → 허용된 10개 동작만 실행(`approve_dev_task` 만 별도 함수 `svc_agent_dev_approve`, owner 위임 필요) → 모든 요청을 `agent_api_requests` 에 기록, 에이전트별 분당 호출 제한.
- 설정 `automation.agent_api.require_verified_identity = true` 로 켜면 검증되지 않은 `agent_*` 직접 호출(MCP 자기 신고)은 거부된다. 기본값은 false(전환 기간). 켜기 전 GPT·Claude 의 호출 경로를 `/api/agent` 로 옮겨야 한다.
- `svc_*` 함수는 service_role 만 실행. service_role 키는 Netlify 함수 환경변수에만 둔다.

### Leaked Password Protection
Supabase Auth 설정(대시보드 → Authentication → Sign In / Providers → Email 의 비밀번호 보안 옵션)에서 켠다. SQL 로는 바꿀 수 없으며, **Pro 플랜 이상에서만 제공**될 수 있다. 사용할 수 없는 플랜이면 강한 비밀번호(16자 이상)·공개 가입 OFF·MFA 로 보완한다.

### Supabase 공식 연동(MCP)의 권한
ChatGPT 등 AI 의 Supabase 연동은 DB 소유자 권한으로 SQL 을 실행하므로 RLS 를 우회할 수 있다. 에이전트 신원은 자기 신고이며 감사 로그로 추적한다. 가능하면 연동을 읽기 전용으로 두고, 쓰기는 `agent_*` 함수만 쓰도록 지침을 둔다 (docs/COLLABORATION.md 7절).

### Content Studio (Phase 3-A, 운영 미적용)
- 콘텐츠·버전·자산·검수 테이블의 브라우저 직접 쓰기 회수(기존 editor 직접 INSERT 정책 제거), 모든 쓰기는 권한 검사·감사 로그가 있는 `studio_*` 함수로만. `rls_test.sql` 기대값도 "차단"으로 갱신
- 비공개 저장소(공개 URL 없음), 업로드 크기·MIME·경로 서버 검사, 저장 객체 메타데이터 대조, 미리보기는 blob URL(CSP 변경 없음)
- 환자 식별·임상 자산 외부 전송 불가(DB CHECK + 어댑터 차단), 로고·의료진·임상·최종 artwork 자동 잠금
- 승인 무결성: 승인 시 불변 매니페스트(본문·자산 지문 해시), 발행 판정은 객체 id·eTag·서버 SHA-256 재확인 후 실패 시 닫힘. 참조 자산 삭제·덮어쓰기·같은 경로 재생성 차단, 정당한 교체는 관리자 승인 철회 후에만
- SHA-256 서버 검증: `/api/studio-asset-verify`(editor 이상 토큰, 30회/분)가 서비스 키로 원본을 내려받아 계산. 서비스 키는 서버 함수 안에서만 사용, `svc_studio_*` 는 service_role 전용이며 사용자 역할을 DB 에서 다시 확인
- 검수: 서버가 총점·기준 판정, 모순 합격 거부, 자기 검수·중복 거부, AI+사람 검수 필수. 신원 강제(`require_verified_identity`) 시 게이트웨이 미경유 에이전트 호출 거부
- 실제 이미지 공급사 호출은 비용 가드 구현 전까지 코드에서 차단, 키 미등록. 실제 게시·계정 연결 없음. 상세: docs/CONTENT_STUDIO.md

## 7. 알려진 한계 (Phase 1)

- 클라이언트의 역할 기반 버튼 표시는 편의 기능이며, 실제 권한은 DB 가 최종 판단합니다.
- 세션은 Supabase 기본값(localStorage)에 저장됩니다. 공용 PC 사용 시 반드시 로그아웃하십시오.
- 로그인 시도 제한은 Supabase Auth 기본 rate limit 에 의존합니다.
