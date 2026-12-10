# CONTENT STUDIO — 광고 이미지·카드뉴스 제작센터 (Phase 3-A)

> 상태: **개발 완료 · GPT 검수 및 관리자 승인 대기** (모듈 상태 `partial`).
> 신규 마이그레이션 `supabase/migrations/20261211000100_content_studio.sql` 은 **운영 DB 미적용**, main 미병합, Netlify 미배포.
> AI 이미지 생성은 **미연동**(비용 가드 미구현으로 실제 호출 차단). 모의(mock) 배경만 동작하며 모의 결과는 승인·외부 사용 불가.

## 1. 범위 구분

| 단계 | 범위 | 이번 작업 |
|---|---|---|
| **3-A Content Studio** | 의뢰서 → 기획안 → 카피·시각 콘셉트 → 제작 → 검수 → 수정 → 승인, 단일 광고 이미지·변형안·다장 카드뉴스, 버전 비교·복원, 미리보기·내려받기, 교차 검수, 승인 게이트, 비공개 저장소 | **구현** |
| 3-A 이후(미구현) | 실제 AI 이미지 생성(이미지 전용 비용 예약 필요), PDF 내보내기, 브랜드 글꼴 파일 내장, 자산 미사용 정리 작업 | 계획만 |
| 3-B Market Radar | 경쟁업체·사례 출처 등록·수집·분석·알림 | 범위 밖 |
| 3-C AI Platform Hub | 플랫폼/모델/단가 관리, 신기술 평가(이미지 도구 비교표의 정식 관리 위치) | 범위 밖 |
| Phase 4 | Character Studio(3D 캐릭터), Video Studio(영상·음성·자막) | 범위 밖 |
| Phase 5 | 외부 발행(SNS·광고 매체) — 승인된 버전만 대상(`studio_is_publishable`) | 범위 밖 |

## 2. 화면

- `/content-studio` 목록: 제목·브랜드·채널·규격·단계·현재 버전·검수 수·갱신 시각. editor 이상 "새 의뢰" 폼(viewer 는 버튼 없음). 상단에 "AI 이미지 생성 미연동" 안내.
- `/content-studio/:contentId` 상세
  - 단계 표시줄(1. 의뢰 ~ 7. 승인 완료)과 역할별 단계 이동 버튼(취소는 admin 이상).
  - 탭: **의뢰·기획**(의뢰서·기획안·카피/시각 콘셉트) / **제작·미리보기**(편집기·실시간 검사·미리보기, 자산 업로드) / **버전 비교**(두 버전 나란히·텍스트 차이·복원) / **검수·승인**(승인 게이트 사유, 검수 기록, 9개 항목 검수 입력, 관리자 결정) / **이력**(단계 이력·결정 기록).
  - 내려받기: PNG·JPG·SVG(편집용)·레이아웃 JSON. 승인 전 버전은 "검수용 초안 · 승인 전 외부 사용 금지" 표시가 들어갑니다. PDF 미구현.
  - "공동 작업실 작업" 링크: 제작 건마다 생성되는 협업 작업(`work_tasks.task_type = 'content_studio'`).
- 모바일: 단일 열, 가로 넘침 없음(Playwright 390px 확인).

## 3. 작업 흐름과 상태

```
brief(의뢰) → plan(기획안) → concept(카피·시각 콘셉트) → production(제작) → review(검수)
   review → revision(수정, 관리자 '수정 요청') → review …
   review → approved(관리자 승인, 버전 잠금)   review → rejected(반려)
   어느 단계든 → cancelled(관리자 취소)
```

- 단계 이동은 `studio_set_stage` 로만, 허용 전이표(`private.studio_transition_ok`) 외 거부. plan 이동에는 기획안, concept 이동에는 카피·시각 콘셉트가 있어야 합니다.
- 새 버전 저장은 production·revision 단계에서만. 저장 시 서버가 다시 검사(`lint`)하고 모의 자산 참조 여부(`has_mock`)를 기록합니다.
- 모든 단계 변경은 `studio_stage_events` 와 `audit_logs` 에 기록되고, 연결된 협업 작업에도 이력이 남습니다.
- 협업 작업 `content_studio` 는 **미배정**으로 만들어지며 텍스트 자동 워커 허용 목록(`private.auto_worker_task_type_ok`)에 없으므로 워커가 가져가지 않습니다(개발·이미지 작업도 동일).

## 4. 데이터 모델 (신규 마이그레이션, 추가만)

| 대상 | 내용 |
|---|---|
| `content_versions` (+열) | `variant_label`, `lint`, `has_mock`, `locked_at`, `locked_by`. 본문 = 레이아웃 문서 `w2.layout.v1`(규격·색·페이지별 템플릿·텍스트 필드·자산 참조), 200KB·1~20쪽 |
| `content_assets` (+열) | `asset_role`(logo/doctor_photo/clinical_photo/facility_photo/final_artwork/reference/ai_background), `locked`, `sensitivity`(none/staff_face/clinical/patient_identifiable), `consent_ref`, `external_transfer_allowed`(**CHECK = false**), `is_mock`, `sha256`, `original_name`, `uploaded_by` |
| `studio_briefs` (신규) | 의뢰서(브랜드·지점·목적·채널·규격·대상·필수 문구·가격·조건·참고·톤·금지 사항·납품 형식), 기획안, 카피·시각 콘셉트, 단계, 협업 작업 id |
| `studio_stage_events` (신규) | 단계 이력(이전·다음 단계, 행위자, 사유) |
| 기존 `quality_reviews`·`approvals` | 검수(9개 항목 점수·판정)·승인 기록에 그대로 사용 |
| 트리거 | 잠긴 버전 수정·삭제 차단(42501), 잠긴 자산의 파일 관련 열 변경 차단 |

권한: 4개 테이블(contents·content_versions·content_assets·quality_reviews)의 authenticated 직접 INSERT/UPDATE/DELETE 를 회수하고 모든 쓰기를 RPC(권한 검사·감사 로그 포함)로만 허용합니다. 조회는 기존대로 관리자 승인 사용자(`is_admin`).

### RPC

- 관리자 화면(본체 private SECURITY DEFINER + public INVOKER 래퍼): `studio_create`, `studio_update_plan`, `studio_set_stage`, `studio_save_version`, `studio_restore_version`, `studio_submit_review`, `studio_decide`, `studio_register_asset`, `studio_add_mock_background`, `studio_list`, `studio_get`, `studio_is_publishable`
- 에이전트(service_role 전용): `agent_studio_get`(저장 경로 제외), `agent_studio_save_version`, `agent_studio_submit_review`
- 역할: viewer 조회 / editor 의뢰·편집·저장·업로드·검수 / admin 결정·취소.

## 5. 품질 기준과 승인 게이트

검수 9개 항목(각 0~100): 한글 텍스트 정확도, 가독성·타이포그래피·레이아웃, 브랜드 일관성, 규격, 사진·치과 해부학 정확성, 의료광고 준수, 채널 적합성, 가격·조건 원문 일치, 최종 시각 검수.

승인(`studio_decide` approve)은 서버에서 아래를 **모두** 만족할 때만 됩니다(`private.studio_gate`):

1. 현재 버전의 서버 검사 통과 — 필수 문구·가격·조건 원문 그대로 포함, 금지 표현 없음(완치·100%·부작용 없·무통·통증 없·보장·최고·유일·1위·전후 비교·비포 애프터 등), 의뢰서 금지 사항 없음, 규격 일치
2. 모의 자산 미포함
3. 단계 = 검수, 검수 대상 = 현재 버전
4. 작성자가 아닌 서로 다른 검수자 2명 이상 합격, 그중 AI 에이전트 1명 이상
5. 합격 점수 ≥ 운영 설정 `quality.criteria.pass_score`(현재 85), 의료광고 준수·가격 원문 일치 점수 포함
6. 불합격 검수 없음

자기 결과물 검수 거부, 같은 검수자 중복 거부(23505). 승인되면 버전이 잠기고(`locked_at`), `approvals` 에 기록, 단계 approved. 잠긴 버전은 수정·삭제 불가. 승인 전·불합격·미검수 버전은 `studio_is_publishable = false` 이므로 Phase 5 발행 대상이 될 수 없습니다.

### 한글·원본 보호 원칙

- 한글 문구는 AI 이미지 모델이 그리지 않습니다. 텍스트는 자체 SVG 렌더러(`src/lib/studio/render.ts`)가 편집 가능한 텍스트 레이어로 합성합니다(가격 원문 그대로, 자동 줄바꿈·글자 크기 맞춤, 넘침 경고).
- 로고·의료진 사진·임상 사진·최종 artwork 는 업로드 시 자동 잠금, 렌더러는 원본 비율 유지(meet)로만 배치하며 변형하지 않습니다.
- AI 배경 지침: 텍스트·얼굴·전후 비교·치아 근접 없음(`BACKGROUND_GUARDRAILS`).
- 환자 식별 정보·임상 사진은 외부 전송 불가: DB CHECK(`external_transfer_allowed = false`) + 어댑터 `assertExternalTransferAllowed` 이중 차단. 민감 자산은 동의 기록 없으면 등록 거부(`SENSITIVE_NO_CONSENT`). 외부 전송 허용은 별도 동의·보안 검토 후 새 마이그레이션으로만 가능.
- 가짜 전후 사진·보장 표현 금지(서버 금지어 + 배경 지침).

## 6. 비공개 저장소

- 버킷 `content-studio`: public=false, 15MB, image/png·jpeg·webp. 경로 `<content_id>/<uuid>.<ext>`.
- storage.objects 정책: 조회 관리자 승인 사용자, 업로드 editor 이상 + 경로 형식 + 진행 중 제작 건만, 덮어쓰기 없음, 삭제 admin 이상.
- `studio_register_asset` 는 실제 저장 객체의 크기·MIME 메타데이터가 신고 값과 같은지 대조(불일치 거부). 브라우저는 SHA-256·MIME·크기를 먼저 검사.
- 미리보기·내려받기: 저장소 클라이언트로 받아 `blob:` URL 사용(공개 URL 없음, CSP img-src self·data·blob 유지).
- 남은 위험: 업로드 성공 후 등록 실패 시 고아 객체가 남을 수 있음(정리 작업 미구현, admin 이 삭제 가능).

## 7. 이미지 생성 어댑터

- 화면용 인터페이스 `src/lib/studio/imageAdapter.ts`(공급사 독립): `ImageProvider.generateBackground(request)`. 지금 동작하는 것은 `mockImageProvider`(로컬 SVG 패턴, "MOCK · 실제 산출물 아님" 표시, `is_mock=true` 로 등록)뿐.
- 서버용 `netlify/lib/studio/imageProviders.ts`: `IMAGE_COST_GUARD_IMPLEMENTED = false`. openai_image·google_gemini_image·stability·adobe_firefly 는 모두 환경변수 읽기·네트워크 호출 전에 `IMAGE_COST_GUARD_NOT_IMPLEMENTED` 로 차단(단위 테스트로 fetch 미호출 확인). 키는 서버 전용 위치에만 둘 예정이며 이번 작업에서 키 등록 없음.

### 이미지 비용 가드 설계(미구현, 다음 단계)

기존 `budget_reservations` 는 토큰 단가 기반이라 이미지(장당·해상도·크레딧 과금)에 그대로 쓰지 않습니다. 실제 호출 전 다음이 필요합니다.

1. 이미지 단가표(공급사·모델·해상도·품질별 장당 원화, 운영 설정·관리자 확인 값)
2. 장 단위 사전 예약(작업당·일·월 한도, 한도 미설정 시 차단) → dispatch → 정산, 응답 불명 시 "과금 불확실"·재호출 차단, 비상 정지 준수 — 2-B 규칙과 같은 흐름
3. 공급사별 데이터 학습 사용·워터마크·라이선스·의료광고 정책 확인 결과 기록
4. 관리자 별도 승인 후 키 등록·실제 호출

### 도구 비교 (참고용 — **공식 페이지 미확인**)

이번 세션에서는 공식 가격·문서 페이지 접속이 실패(DNS 오류)하여 아래 수치는 **검색 요약 기준이며 미확인**입니다. 계약·호출 전 공식 문서로 재확인해야 합니다.

| 도구 | 공식 API | 가격(미확인) | 특징·주의 |
|---|---|---|---|
| OpenAI 이미지 | 있음 | 토큰 기반, 수치 상충 | 편집·마스크 지원, 기본 학습 미사용(확인 필요), 구 모델 종료 일정 있음 |
| Google Gemini 이미지 | 있음 | 장당 약 $0.04~0.24(모델·해상도별) | 4:3·9:16 등 다양한 비율, SynthID 워터마크, 무료 등급은 데이터 사용 가능 |
| Adobe Firefly | 기업 계약 | 미확인 | 상업 안전성 강조, 면책은 별도 권한 필요 |
| Stability | 있음 | 크레딧(1크레딧=$0.01, 3~8크레딧/장) | 매출 $1M 미만 커뮤니티 라이선스 |
| Ideogram | 있음 | 장당 약 $0.008~0.20 | 텍스트 렌더링 강점(단, 한글은 자체 합성 원칙 유지) |
| Recraft | 있음 | 래스터 약 $0.035, 벡터 약 $0.08 | SVG 출력 |
| Canva Connect / Bannerbear | 템플릿 자동 채움 | Enterprise 제한 가능 / 월 $49~ | 레이아웃 합성 대안 |

- 10:7·2:1 을 기본 지원하는 공급사는 확인되지 않음 → 근접 비율로 생성 후 자체 렌더러가 잘라 배치(`slice`).
- 의료광고 관련 공급사 정책 제한은 전부 미확인.

## 8. 테스트

| 종류 | 위치 | 내용 |
|---|---|---|
| DB·RLS | `supabase/tests/studio_test.sql`(약 37항목), `rls_test.sql` 갱신 | 권한·교차 사용자, 워커 경계, 규격·납품 형식, 단계 전이, 서버 검사, 모의 차단, 자기 검수·중복·역할, 게이트, 승인 잠금·삭제 불가, 불합격 차단, 저장소 경로·확장자·종료 건·메타데이터·MIME, 임상 자산 잠금, 외부 전송 불가, 동의 없는 민감 자산, 에이전트 조회 경로 숨김, 직접 쓰기 차단, 감사·단계 이력 |
| 단위 | `tests/studio.test.ts`(23) | 금지어 SQL·TS 일치, 검사, 비율, 렌더 이스케이프·href 제한, 모의 표시, 가격 원문, 줄바꿈·넘침, 초안 표시, 전 규격×템플릿, 어댑터 전송 차단·지침, 실제 공급사 차단(fetch 미호출·env 미사용), 버전 차이 |
| E2E(로컬 DB) | `tests/e2e/studio.e2e.ts`(7) | 화면 검사 = 서버 검사(6사례), 전체 흐름(모의 차단 → 수정 요청 → 에이전트 저장 → 자기 검수 거부 → GPT+편집자 합격 → 승인·잠금·발행 가능), 협업 작업 미배정·워커 비대상 |
| 화면 | Playwright(세션 내, 저장소 미포함) | 목록·폼·상세·미리보기·게이트·비교·편집기 실시간 검사·이스케이프·역할별 버튼·모바일 — 19항목 통과 |

명령: `npm run check`, `npm run build`, `sudo -u postgres ./scripts/test-db.sh`, `./scripts/test-worker-e2e.sh`.

### 실행하지 못한 검증 / 미검증

- 실제 Supabase Storage 동작(운영 storage.objects 정책 생성 권한, 업로드 MIME 강제, 다운로드) — 로컬은 storage 스텁으로 검증
- 실제 PostgREST 경유 RPC 호출(로컬은 직접 SQL·역할 전환)
- 글꼴 차이: 내보내기 결과는 사용자 기기의 한글 글꼴(Pretendard·Noto Sans KR 등)에 따라 달라질 수 있음
- 실제 이미지 공급사 호출·가격·약관(공식 페이지 미확인)
- `automation.agent_api.require_verified_identity` 를 켜면 `agent_studio_*` 를 에이전트 게이트웨이 허용 목록에 추가해야 함(2-B 변경을 피하려고 이번에 추가하지 않음)

## 9. 운영 적용 절차 (관리자 승인 후에만)

1. GPT 검수 통과 → 관리자 승인
2. Netlify 자동 게시 잠금
3. 개발 브랜치를 main 에 병합
4. Supabase SQL Editor 에서 `20261211000100_content_studio.sql` **1회** 실행(기존 마이그레이션 재실행 금지)
5. 확인: 버킷 `content-studio`(public=false, 15MB, 3개 MIME), storage.objects 정책 3개, 신규 테이블 RLS 활성, Security Advisor 신규 경고 없음, 2-B/2-C 확인 SQL(`check_collab_automation.sql`·`check_collab_scheduler.sql`) 그대로 true
6. 새 배포 수동 게시 → 화면에서 시험 의뢰 1건(모의) 흐름 확인 후 취소 → 잠금 해제

### 롤백

- 화면: 이전 배포로 되돌리기(Netlify)
- DB: 신규 테이블·함수·정책·트리거·버킷 삭제, 추가 열 삭제, 4개 테이블의 회수 권한·정책을 Phase 1 상태로 복원. 데이터가 생긴 뒤에는 삭제 전에 백업 필요. 롤백 SQL 은 적용 승인 시 실행 직전 운영 정의와 대조해 작성·로컬 검증합니다(이번 작업에서는 운영 미적용이므로 미작성).
