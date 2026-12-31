# SETUP — 설치·배포 설정 절차

> 이 문서의 Supabase/Netlify 작업은 **관리자가 직접** 수행합니다. 개발 에이전트는 Supabase 접속 정보 없이 마이그레이션 파일만 작성했으며 실제 DB 에 실행하지 않았습니다.

## 1. 로컬 개발

```bash
node -v            # 20 이상 (Netlify 는 22 사용)
npm install
cp .env.example .env.local
# .env.local 에 VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY 입력
npm run dev        # http://localhost:5173
```

로컬에서 `/api/*` 서버 함수까지 확인하려면 Netlify CLI 의 `netlify dev` 를 사용합니다(선택).

## 2. Supabase 설정 (순서대로)

### 2-1. 마이그레이션 적용

방법 A — **SQL Editor (가장 간단)**
1. Supabase Dashboard → 프로젝트 `white2-ai-marketing` → SQL Editor
2. 아래 파일을 **순서대로** 각각 붙여넣고 Run
   1. `supabase/migrations/20261207000100_core_schema.sql`
   2. `supabase/migrations/20261207000200_security_rls.sql`
   3. `supabase/migrations/20261207000300_rpc_and_reference_data.sql`
3. 오류가 나면 중단하고 오류 메시지를 개발 담당에게 전달 (부분 적용 상태에서 재실행하지 말 것)

방법 B — **Supabase CLI**
```bash
npx supabase login
npx supabase link --project-ref <PROJECT_REF>
npx supabase db push        # supabase/migrations 를 순서대로 적용
```

### 2-2. 인증 설정

1. Authentication → Sign In / Providers → **Allow new users to sign up 끄기**
2. Authentication → URL Configuration → Site URL: `https://<netlify-사이트>.netlify.app` (또는 연결한 도메인)
3. Authentication → Users → **Add user → Create new user** (관리자 이메일/비밀번호, Auto Confirm 체크)
4. SQL Editor 에서 `supabase/snippets/bootstrap_owner.sql` 의 이메일을 바꿔 실행 → 소유자 등록

### 2-3. 보안 확인

- Project Settings → Data API → Exposed schemas: `public` 만 (private 추가 금지)
- 신규 테이블 자동 API 노출: 비활성 유지 / 신규 테이블 자동 RLS: 설정 상태 확인
- Advisors → Security Advisor 실행

### 2-4. 키 확인 위치

Project Settings → API Keys
- **anon / publishable** 키 → `VITE_SUPABASE_ANON_KEY`, `SUPABASE_ANON_KEY`
- **service_role / secret** 키 → Phase 2 에서 `SUPABASE_SERVICE_ROLE_KEY` (Functions 전용). 지금은 등록 불필요

## 3. Netlify 환경변수

Netlify → Sites → `white2-ai-marketing` → **Site configuration → Environment variables → Add a variable**

| 이름 | 값 | Scopes | 필요 시점 |
|---|---|---|---|
| `VITE_SUPABASE_URL` | `https://<ref>.supabase.co` | Builds (+Functions) | **지금** |
| `VITE_SUPABASE_ANON_KEY` | anon/publishable 키 | Builds (+Functions) | **지금** |
| `SUPABASE_URL` | 위와 동일 URL | Functions | 지금 (서버 상태 확인 함수) |
| `SUPABASE_ANON_KEY` | anon/publishable 키 | Functions | 지금 |
| `SUPABASE_SERVICE_ROLE_KEY` | service_role 키 | **Functions 만** | Phase 2 |
| `OPENAI_API_KEY` | **신규 발급** 키 (전문칼럼 키 재사용 금지) | **Functions 만** | Phase 2 |
| `ANTHROPIC_API_KEY` | 신규 발급 키 | **Functions 만** | Phase 2 |
| `GEMINI_API_KEY` | 신규 발급 키 (AI 단톡방의 Gemini, docs/AI_ROOM.md) | **Functions 만** | AI 단톡방 |

등록/변경 후: Deploys → **Trigger deploy → Clear cache and deploy site** (VITE_ 변수는 빌드 시점에 반영)

## 4. Netlify 빌드 설정 (저장소 `netlify.toml` 이 우선 적용)

- Build command: `npm run build`
- Publish directory: `dist`
- Functions directory: `netlify/functions`
- Node: 22

## 5. 배포 후 확인 체크리스트

1. 사이트 접속 → (환경변수 미등록 시) "환경 설정 미완료 — 접속 차단" 화면이 보이면 정상 차단 동작
2. 환경변수 등록·재배포 후 → 로그인 화면
3. 승인되지 않은 계정으로 로그인 → "승인되지 않은 계정" 화면
4. 소유자 계정 로그인 → 종합 운영 현황 (데이터 0 / 미연동 표시)
5. 운영 설정 → 수정 → 변경 사유 입력 → 저장 → 변경 이력 → 이전 버전 복원
6. 운영 설정 하단 "서버 환경변수 상태" → 확인 → `SUPABASE_URL`/`SUPABASE_ANON_KEY` 설정됨 표시

## 6. 로컬 DB 테스트 (선택, 개발자용)

```bash
sudo service postgresql start
sudo -u postgres ./scripts/test-db.sh
```
실제 Supabase 에 접속하지 않고 임시 로컬 DB 에서 마이그레이션·RLS 를 검증합니다.
