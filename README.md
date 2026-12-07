# WHITE E AI MARKETING CENTER

화이트이치과의 콘텐츠 제작, AI 협업(GPT·Claude), 품질관리, 경쟁업체 모니터링, 신기술 연구, 광고·데이터 분석을 통합 관리하는 **관리자 전용 AI 마케팅 운영센터**입니다.

> 현재 단계: **Phase 1 — 보안이 확보된 관리자 페이지 골격 + 데이터 관리 기반**
> 실제 AI 제작, 외부 플랫폼 연동, 예약 작업, 콘텐츠 발행, 환자 데이터 연동은 아직 수행하지 않습니다.

## 기술 구성

| 영역 | 사용 기술 |
|---|---|
| 프론트엔드 | React 19 + Vite + TypeScript, react-router, Chart.js |
| 인증/DB | Supabase Auth + PostgreSQL (RLS), 리전 Seoul |
| 서버 함수 | Netlify Functions (`netlify/functions`) |
| 배포 | Netlify (GitHub `main` 자동 배포), 빌드 `npm run build` → `dist` |

## 빠른 시작

```bash
npm install
cp .env.example .env.local   # VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY 입력
npm run dev
```

환경변수가 없으면 앱은 **"환경 설정 미완료 — 접속 차단"** 화면만 표시하고 어떤 데이터도 요청하지 않습니다.

## 주요 명령

| 명령 | 내용 |
|---|---|
| `npm run dev` | 로컬 개발 서버 |
| `npm run build` | 타입 검사 + 프로덕션 빌드 (`dist/`) |
| `npm run typecheck` | TypeScript 검사 |
| `npm run lint` | ESLint |
| `npm test` | 단위 테스트 (Vitest) |
| `npm run check:secrets` | 민감 정보 노출 검사 (저장소 + 빌드 산출물) |
| `npm run check` | 위 검사 전체 |
| `./scripts/test-db.sh` | 로컬 PostgreSQL에서 마이그레이션 + RLS 테스트 (실제 Supabase에 접속하지 않음) |

## 문서

| 문서 | 내용 |
|---|---|
| [CLAUDE.md](CLAUDE.md) / [AGENTS.md](AGENTS.md) | AI 개발 에이전트(Claude / GPT·Codex) 공통 규칙 |
| [docs/HANDOFF.md](docs/HANDOFF.md) | 에이전트 간 작업 상태 공유(인수인계) |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 구조와 모듈 설계 |
| [docs/ROADMAP.md](docs/ROADMAP.md) | Phase 별 개발 계획과 현재 상태 |
| [docs/DATABASE.md](docs/DATABASE.md) | 테이블 설계와 관계 |
| [docs/SECURITY.md](docs/SECURITY.md) | 인증·권한·비밀정보 관리 |
| [docs/COLLABORATION.md](docs/COLLABORATION.md) | GPT·Claude 공동 작업 엔진: 프로토콜, 실행 방식(수동/자동), 첫 공동 작업 테스트 |
| [docs/SETUP.md](docs/SETUP.md) | Supabase·Netlify 설정 절차 |
| [docs/QUALITY_POLICY.md](docs/QUALITY_POLICY.md) | 콘텐츠 품질 기준 |
| [docs/OPERATIONS.md](docs/OPERATIONS.md) | 운영 절차 |

## 기존 전문칼럼 프로젝트 보호

`white2dental/white2-column` 저장소, 그 자동화 예약 작업, 카페24 홈페이지, 기존 OpenAI API 키/예산은 **이 프로젝트에서 수정하지 않습니다.** 향후 연동은 읽기 전용 인터페이스(`integration_connections`, `contents.source_system = 'white2-column'`)로만 설계되어 있습니다.
