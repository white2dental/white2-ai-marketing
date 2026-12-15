# ROADMAP — 개발 계획과 현재 상태

> 단일 기준: 모듈 상태는 `src/modules/registry.ts` 와 이 문서가 일치해야 합니다.

## 현재 상태 요약 (2026-12-10)

| No | 모듈 | 상태 | Phase |
|---|---|---|---|
| 1 | Overview Dashboard — 종합 운영 현황 | **운영(구현)** | 1 |
| 2 | AI Collaboration Engine — GPT·Claude 공동 작업실 | **운영(구현)** 2-A·2-B·2-C 운영 적용(문서형 작업 자동 처리, 개발·제작 작업은 세션 실행) | 2 |
| 3 | Content Studio — 이미지·카드뉴스 | **일부 구현** 3-A 제작 기반 개발·1차 검수 반영, 재검수 대기(운영 DB 미적용, AI 이미지 생성 미연동) | 3 |
| 4 | Character Studio — 3D 캐릭터 라이브러리 | 개발 예정 | 4 |
| 5 | Video Studio — 영상·음성·자막·편집 | 개발 예정 | 4 |
| 6 | Content Library — 콘텐츠·결과물 | 개발 예정 (DB 준비됨) | 2 |
| 7 | Quality Control — 품질 검수·관리자 평가 | 개발 예정 (DB 준비됨) | 2 |
| 8 | Market Radar — 경쟁업체·사례 분석 | 개발 예정 (DB 준비됨) | 3 |
| 9 | AI Platform Hub — 외부 AI 플랫폼·신기술 | 개발 예정 (DB 준비됨) | 3 |
| 10 | Publishing Center — SNS 발행 | 개발 예정 | 5 |
| 11 | Advertising Center — 광고 소재·성과 | 개발 예정 | 5 |
| 12 | Intelligence Center — SEO·GEO·광고·CRM | 개발 예정 | 6 |
| 13 | Notification Center — 통합 알림 | 개발 예정 (DB 준비됨) | 2 |
| 14 | Cost Management — API 비용·예산 | 개발 예정 (DB 준비됨) | 2 |
| 15 | System Settings — 운영 설정·권한 | **일부 구현** (설정·이력·복원) | 1 |

## Phase 1 — 기반 (완료)

- [x] React + Vite + TypeScript 관리자 SPA, 한국어 UI, 좌측 사이드바, 모바일 기본 조회
- [x] Supabase Auth 로그인 + 관리자 승인 게이트, 환경변수 미설정 시 전체 차단
- [x] 초기 DB 스키마 22개 테이블 + RLS + 명시적 GRANT + 감사 로그
- [x] 종합 대시보드 (기간 필터, 일/주/월 집계, 그래프·표)
- [x] 운영 설정 8종 + 변경 이력 + 이전 버전 복원 (모두 "미연동" 표시)
- [x] Netlify 배포 설정, 보안 헤더, 서버 환경변수 상태 확인 함수
- [x] 문서 일체, 단위 테스트, 로컬 DB RLS 테스트, 민감정보 검사

## Phase 2-A — 공동 협업 엔진 (완료)

- [x] 작업 등록·배정·우선순위, 지시/결과/질문/답변/검수 메시지, 진행률, 실행 기록, 작업별 비용 기록
- [x] 중복 실행 방지(행 잠금 + 유니크 인덱스 + 잠금 만료), 실패/재시도, 보류/해제, 취소, 관리자 승인
- [x] 공동 작업실 화면(목록·그래프·표·상세 타임라인), 테스트 작업 분리
- [x] 운영 설정 입력 화면(숫자·선택·슬라이더·스위치·금액·목록), 설정 값 서버 검증
- [x] 보안 검토 반영(get_my_admin_profile invoker, 직접 쓰기 권한 회수, 감사 로그)
- [x] (2-B로 이동) 자동 실행 워커, 에이전트별 전용 토큰 API

## Phase 2-B — 자동 협업 엔진 (운영 적용)

- [x] 에이전트 전용 토큰 + `POST /api/agent` (서버 신원 검증, 허용 동작 목록, 분당 제한, 요청 기록)
- [x] Security Advisor 경고 10건 해소 (본체 private 이동 + invoker 래퍼, 권한 검사 유지)
- [x] 서버 워커: 실행 1개 보장·임대·펜싱, 재시도, 비상 정지, 자동 교차 검수, 제한된 재작업
- [x] 비용 사전 예약(원자적), 작업당·일·월 한도, 한도 미설정 시 차단, 과금 불확실 처리
- [x] 자동 실행 관리 화면 `/collaboration/automation`
- [x] 운영 DB 마이그레이션 적용, 실제 모드 1회 성공(2026-12-08)

## Phase 2-C — 정기 자동 실행 (운영 적용)

- [x] 예약 함수(5분) → 서명 트리거 → 백그라운드 워커, 슬롯당 1회·진행 중 1개, 정기 실행 스위치
- [x] main 병합·운영 적용, 실제 정기 실행 1회 96점·관리자 승인 done (예약 함수 등록 핫픽스 포함)

## Phase 2 — 이후 순서 (권장)

1. **관리자 계정 관리 화면** (owner 전용 RPC: 승인/역할 변경/비활성화)
2. **AI Collaboration Engine**
   - 작업 큐 등록·배정 UI, 에이전트 간 메시지 스레드 (`work_tasks`, `task_messages`)
   - Netlify Function 워커: 작업 점유(lock) → 모델 호출 → `task_runs`/`api_usage` 기록 → 결과 메시지
   - 예산 가드: `budget.monthly_krw` 초과 시 서버에서 호출 차단
   - 별도 신규 API 키 사용 (기존 전문칼럼 키와 분리)
3. **Quality Control**: 검수 체크리스트, 승인 대기함, 평가 → 대시보드 품질 지표 실데이터화
4. **Content Library**: 콘텐츠·버전·결과물 관리, Supabase Storage(비공개 버킷)
5. **Notification Center**, **Cost Management**
6. 전문칼럼 읽기 전용 연동 (관리자 승인 후)

## Phase 3 — 제작·분석 확장

### 3-A Content Studio (제작 기반 · GPT 1차 검수 반영 · 재검수 및 관리자 승인 대기) — 상세 [CONTENT_STUDIO.md](CONTENT_STUDIO.md)

- [x] 의뢰서·기획안·카피/시각 콘셉트·제작·검수·수정·승인 단계, 협업 작업 연결
- [x] 단일 광고·변형안·다장 카드뉴스, 1:1·2:1·9:16·10:7·4:3·사용자 지정 규격, 버전 비교·복원
- [x] 자체 SVG 렌더러로 한글 합성(AI 가 한글을 그리지 않음), PNG·JPG·SVG·JSON 내려받기, 승인 전 초안 표시
- [x] 서버 검사(가격 원문·금지 표현·금지 사항·규격), 9개 항목 교차 검수, 승인 게이트·버전 잠금
- [x] 서버 총점 계산·핵심 항목 90/기타 60·치명 결함·모순 합격 거부, AI+사람 시각 검수 필수, 현재 버전만 결정
- [x] 불변 승인 매니페스트(본문·페이지 순서·자산 지문 해시), 발행 판정 실패 시 닫힘, 승인 철회, 서버 SHA-256 검증 함수, 참조 자산 삭제·교체·재생성 차단
- [x] 채널 범위 정리(Instagram·Facebook 페이지·Threads 우선, GBP·YouTube 커뮤니티 조건부, 네이버·카카오·TikTok 제외), 4:5·1.91:1, 발행 준비 데이터(게시 없음)
- [x] 비공개 저장소·자산 잠금·외부 전송 차단·동의 없는 민감 자산 거부
- [x] 공급사 독립 이미지 어댑터 + 모의 공급사(실제 공급사는 미연동으로 차단)
- [ ] 운영 DB 적용·main 병합·배포 — 관리자 승인 대기
- [x] 후속 1: 이미지 전용 비용 가드(예약·dispatch·정산·대사·한도·비상 정지, 장당/토큰/크레딧, 기본 OFF·단가 미등록) — GPT 검수·관리자 승인 대기, 운영 미적용 ([CONTENT_STUDIO.md](CONTENT_STUDIO.md) 7절)
- [ ] 후속 2(별도 승인): 실제 생성 공급사 1곳 연동(제안: OpenAI 이미지 API, 공식 문서 확인 조건) → 후속 3: 제작·시각 검수·자동 재작업 실행기 → SNS 발행
- [ ] PDF 내보내기, 브랜드 글꼴, 실제 Storage 검증(배포 후)

### 3-B Market Radar · 3-C AI Platform Hub (개발 예정)

Market Radar(출처 등록·수집·분석·알림), AI Platform Hub(플랫폼/모델/단가 관리, 신기술 평가 — 이미지 도구 비교표 정식 관리)

## Phase 4 — 고품질 비주얼

Character Studio, Video Studio (외부 이미지·영상·음성 플랫폼 연동)

## Phase 5~6 — 발행·광고·인텔리전스

Publishing Center(Instagram → Facebook Pages → Threads 공식 API 순, GBP·YouTube 커뮤니티는 권한 확인 후, 네이버·카카오·TikTok 제외 — 3-A 발행 준비 데이터 사용), Advertising Center, Intelligence Center (CRM은 비식별 집계만, 별도 개인정보 보안 검토 후)
