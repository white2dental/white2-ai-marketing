# ARCHITECTURE — 시스템 구조

## 1. 전체 구성

```
[관리자 브라우저]
   │  React SPA (Netlify CDN, dist/)
   │  - 공개 키만 보유: VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY
   │
   ├──► Supabase Auth ── 이메일/비밀번호 로그인 (공개 가입 비활성화)
   │
   ├──► Supabase Data API (PostgREST) ── 사용자 JWT로 호출
   │        └─ PostgreSQL: 모든 테이블 RLS + 명시적 GRANT
   │             - private.is_admin() / has_min_role() 로 판정
   │             - security invoker RPC: 대시보드 집계 (RLS 적용)
   │             - security definer RPC: 설정 변경/복원 (함수 내부 역할 검사 + 감사 로그)
   │
   └──► Netlify Functions (/api/*) ── 서버 환경변수(비밀) 사용 위치
            - Phase 1: /api/system-status (설정 여부만 반환)
            - Phase 2+: AI 호출, 비용 기록, 작업 큐 워커 (service_role)
```

## 2. 프론트엔드 디렉터리

```
src/
├─ main.tsx, App.tsx          # 라우팅. 환경변수 검증 실패 시 전체 차단
├─ auth/                      # AuthProvider, AccessGate(승인 관리자만), LoginPage, ConfigMissingPage
├─ components/
│  ├─ layout/                 # AppLayout(상단바), Sidebar(레지스트리 기반)
│  ├─ ui/                     # Panel, StatTile, Badge, EmptyState, PeriodFilter, ViewToggle
│  └─ charts/                 # Chart.js 설정, 고정 팔레트, LineChart/BarChart
├─ lib/                       # env 검증, supabase 클라이언트, 기간 계산(KST), 포맷, 라벨
├─ services/                  # Supabase 호출 계층 + 오류 변환
├─ types/                     # RPC/테이블 타입
├─ modules/
│  ├─ registry.ts             # 15개 모듈 정의 (단일 기준)
│  ├─ overview/               # 1. 종합 대시보드 (구현)
│  ├─ settings/               # 15. 운영 설정 (일부 구현)
│  └─ placeholder/            # 미개발 모듈 공통 화면 ("개발 예정")
└─ styles/app.css
```

### 모듈 확장 방법

1. `src/modules/<id>/<Name>Page.tsx` 작성 (데이터는 `src/services/` 경유)
2. `src/modules/registry.ts` 에서 해당 모듈 `status` 를 `active`/`partial` 로 변경
3. `src/App.tsx` 의 `IMPLEMENTED` 맵에 지연 로딩으로 연결
4. 필요한 테이블/RPC는 새 마이그레이션으로 추가 + RLS 테스트

각 모듈은 독립 폴더·서비스·타입을 가지며 다른 모듈의 내부 구현을 import 하지 않습니다(공통 요소는 `components/`, `lib/`).

## 3. 인증 흐름

1. 환경변수 검증 (`lib/env.ts`): 누락/오류 → 차단 화면. service_role·secret 키 감지 → 치명적 차단.
2. Supabase 세션 확인 → 없으면 `/login`.
3. 로그인 후 `get_my_admin_profile()` 호출 → `admin_users` 에 활성 상태로 등록된 경우에만 `ready`.
4. `ready` 가 아니면 `AccessGate` 가 내부 페이지를 렌더링하지 않으므로 내부 데이터 요청 자체가 발생하지 않음.
5. UI 차단과 별개로, 실제 데이터 보호는 DB RLS 가 담당 (UI 우회 시에도 0건/권한 오류).

## 4. 대시보드 데이터 흐름

`OverviewPage` → `useDashboard(range, bucket)` → `get_dashboard_overview(p_from, p_to, p_bucket)` 1회 호출 → JSON.

- 기간: KST 자정 기준 `[from, to)`, 최대 400일
- 집계 단위: 일/주/월 (`date_trunc` + `generate_series` 로 빈 구간도 0으로 채움)
- 품질 점수: 검수가 없는 구간은 `null`(그래프에서 비움) — 0점으로 표시하지 않음
- 승인 대기·작업 큐·알림은 기간 무관 현재 시점 값

## 5. AI 플랫폼 확장 구조 (특정 모델 비종속)

- `ai_platforms` (공급사) → `ai_models` (모델, 단가) → `ai_agents` (역할) 3단 구조
- 작업 단계별 모델 선택은 운영 설정 `platform.model_assignments` 에 플랫폼 코드로 저장
- 이미지·영상·음성 플랫폼도 `category` 만 달리해 같은 구조로 추가
- API 키는 DB에 저장하지 않고 `credential_env_var` 에 **환경변수 이름만** 기록
- 실행 기록(`task_runs`) · 사용량(`api_usage`) · 결과물(`content_assets`) 이 플랫폼/모델 ID를 참조하므로 플랫폼별 비용·품질 비교 가능

## 6. 기존 전문칼럼 프로젝트 연동 인터페이스 (설계만)

- `integration_connections` 의 `white2-column` 행 (status = `not_connected`)
- 방향: **읽기 전용 inbound**. 기존 시스템에는 쓰지 않음
- 매핑: 칼럼 → `contents(content_type='column', source_system='white2-column', external_ref=<원본 ID/URL>)`
- `unique(source_system, external_ref)` 로 중복 가져오기 방지
- 구현 시 Netlify Function(서버)에서 기존 시스템의 공개/읽기 전용 엔드포인트만 호출. 기존 키·예산 공유 금지

## 7. 배포

- GitHub `main` push → Netlify 자동 빌드 (`npm run build`, Node 22) → `dist/` 게시
- `netlify.toml`: SPA 리다이렉트, 보안 헤더(CSP, X-Frame-Options DENY, noindex 등), 함수 디렉터리
- `VITE_*` 변수는 **빌드 시점**에 번들로 들어가므로 변경 후 재배포 필요
