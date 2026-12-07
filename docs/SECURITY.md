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

## 6. 알려진 한계 (Phase 1)

- 클라이언트의 역할 기반 버튼 표시는 편의 기능이며, 실제 권한은 DB 가 최종 판단합니다.
- 세션은 Supabase 기본값(localStorage)에 저장됩니다. 공용 PC 사용 시 반드시 로그아웃하십시오.
- 로그인 시도 제한은 Supabase Auth 기본 rate limit 에 의존합니다.
