# CONTENT STUDIO — 광고 이미지·카드뉴스 제작센터 (Phase 3-A)

> 상태: **제작 기반 개발 완료 · GPT 1차 검수(수정 후 재검수) 반영 · GPT 재검수 대기** (모듈 상태 `partial`).
> 신규 마이그레이션 `supabase/migrations/20261211000100_content_studio.sql` 은 **운영 DB 미적용**, main 미병합, Netlify 미배포.
> 이 단계는 **제작 기반**입니다. AI 이미지 생성은 **미연동**(비용 가드 미구현으로 실제 호출 차단), 제작·검수 자동 실행도 **미구현**
> (작업 유형 `content_studio` 는 텍스트 워커 대상이 아님). 실제 게시·계정 연결도 **미연동**입니다.

## 1. 범위 구분과 다음 단계 순서

| 단계 | 범위 | 상태 |
|---|---|---|
| **3-A Content Studio(이번)** | 의뢰서 → 기획안 → 카피·시각 콘셉트 → 제작 → 검수 → 수정 → 승인, 단일 광고·변형안·다장 카드뉴스, 버전 비교·복원, 미리보기·내려받기, 교차 검수, 서버 승인 게이트, 불변 승인 매니페스트, 발행 판정(실패 시 닫힘), 승인 철회, 비공개 저장소·서버 SHA-256 검증, 발행 준비 데이터 | **구현** |
| 3-A 다음(필수, 별도 승인) | ① 이미지 전용 비용 예약·정산(7절) → ② 실제 이미지 생성 공급사 1곳 연동 → ③ 제작·검수 자동 실행 파이프라인(전용 실행기, 텍스트 워커와 분리) | 계획 |
| 발행 연동(검수 완료 뒤 순차) | Instagram → Facebook Pages → Threads 공식 API 게시(발행 준비 데이터 → 승인 매니페스트 재판정 → 게시). Google 비즈니스 프로필·YouTube 커뮤니티 이미지 게시는 권한·API 승인 확인 후 검토 | 계획 |
| 범위 밖 | 네이버 전체(블로그·플레이스 등), 카카오 전체(채널 등), TikTok — 조사·연동·전용 UI·수동 패키지·계정 설정 모두 개발하지 않음. 공식 홈페이지 추가 게시는 필요성 확인 전 보류(기존 칼럼 운영 유지) | 제외 |
| 3-B Market Radar · 3-C AI Platform Hub | 경쟁·사례 분석 / 플랫폼·모델·단가 관리(이미지 도구 비교표의 정식 관리 위치) | 범위 밖 |
| Phase 4 | Character Studio, Video Studio(YouTube 영상·Shorts 포함) | 범위 밖 |

미구현: PDF 내보내기, 브랜드 글꼴 파일 내장, 고아 저장 객체 정리 작업, 수동 게시용 ZIP 패키지(관리자 확정 범위에 따라 이번에는 공통 데이터만).

## 2. 화면

- `/content-studio` 목록: 제목·브랜드·채널·규격·단계·현재 버전·갱신 시각. editor 이상 "새 의뢰"(viewer 는 버튼 없음). "AI 이미지 생성 미연동" 안내.
  - 빠른 제작: 의뢰를 등록하면 같은 화면에 **카피 초안** 패널이 열린다(`/content-studio?draft=<contentId>`). 목록의 "카피 작성·수정"으로 다시 연다. 수동 입력이며 자동 카피 생성은 미연동. 저장 위치는 상세 화면 "의뢰·기획" 탭과 같은 기획(`key_message`)·콘셉트(`copy`).
- `/content-studio/:contentId` 상세
  - 단계 표시줄과 역할별 단계 버튼(취소·철회는 admin 이상).
  - 탭: **의뢰·기획** / **제작·미리보기**(편집기·실시간 검사·미리보기, 자산 업로드·서버 검증 상태) / **버전 비교**(복원) / **검수·승인**(게이트 사유, 서버 판정 기준 안내, 9개 항목 검수, 치명 결함 입력, 모순 합격 사전 차단, 관리자 결정, 승인 후 **발행 준비** 패널) / **이력**.
  - 제작 탭의 **이미지 선택**(제작·수정 단계, editor 이상): 등록된 이미지를 썸네일로 보고 골라 현재 페이지의 배경·사진 칸에 넣거나 뺀다. 서버 검증된 자산만 새로 넣을 수 있고(민감 자산은 동의 근거 필요), 모의·시험 이미지는 따로 표시한다. 저장은 기존 ‘새 버전으로 저장’. AI 이미지 생성은 미연동.
  - 발행 준비 패널(승인·철회 상태에서 표시): 발행 가능 판정 결과, 승인 매니페스트 해시, 발행 준비 목록·저장·취소, 승인 철회(admin). 실제 게시 버튼 없음("미연동").
  - 내려받기: PNG·JPG·SVG·레이아웃 JSON. 승인 전 버전은 "검수용 초안 · 승인 전 외부 사용 금지" 표시.
- 모바일 390px 가로 넘침 없음(Playwright 확인).

## 3. 작업 흐름과 상태

```
brief → plan → copy_concept → production → review ─┬→ approved ──(관리자 철회)──→ withdrawn → revision → review …
                                         ↑ revision ←┘ (수정 요청)         
                                         review → rejected(반려)      어느 단계든(승인 제외) → cancelled(관리자)
```

- 단계 이동은 `studio_set_stage` 의 허용 전이표로만. 승인 건은 취소 대신 먼저 **철회**해야 합니다.
- 버전 저장은 production·revision 에서만. 저장 시 서버 검사(`lint`)·모의 포함 여부 기록.
- 승인·수정 요청·반려 결정은 **현재 버전에 대해서만**(이전 버전 id 로 결정 불가).
- 모든 단계 변경은 `studio_stage_events`·`audit_logs` 와 공동 작업실 작업 이력에 남습니다.

## 4. 데이터 모델 (신규 마이그레이션 1개, 기존 마이그레이션 무수정)

| 대상 | 내용 |
|---|---|
| `content_versions` (+열) | `variant_label`, `lint`, `has_mock`, `locked_at`, `locked_by`. 본문 = `w2.layout.v1` |
| `content_assets` (+열) | 역할·잠금·민감도·동의 기록·외부 전송 불가 CHECK·모의·`sha256`(브라우저 신고)·**`storage_object_id`·`storage_etag`(서버 지문)**·**`sha256_source`(client_declared/server_verified/mismatch)**·`detected_mime`·`verified_at`. 저장 경로·저장 객체는 1회만 등록(유니크) |
| `studio_briefs` | 의뢰서·기획안·콘셉트·단계(+`withdrawn`)·협업 작업 id. 채널 = Instagram 피드/스토리·Facebook 페이지·Threads·Google 비즈니스 프로필(조건부)·YouTube 커뮤니티(조건부)·기타 |
| `studio_stage_events` | 단계 이력 |
| `studio_release_manifests` | 승인 시 1회 생성, **수정·삭제 불가**. `w2.release.v1`: 버전·본문 SHA-256·렌더러·규격·페이지 순서·참조 자산 지문(객체 id·eTag·크기·MIME·SHA-256)·의뢰 핵심(가격·필수 문구)·검수·승인 + `manifest_sha256` |
| `studio_release_revocations` | 승인 철회 기록(추가만) |
| `studio_publish_plans` | 발행 준비(Phase 5 연결 인터페이스): 채널·계정 표시 이름(자격 증명 아님)·지점·언어·게시 문구·해시태그·CTA·https 링크·이미지 순서·예정 시각·스냅샷과 해시. 상태 `draft`/`cancelled` 만(게시 상태 없음), 스냅샷 수정 불가 |

권한: 콘텐츠·버전·자산·검수 및 신규 테이블은 authenticated 직접 쓰기 없음 → 모든 쓰기는 권한 검사·감사 로그가 있는 RPC. 조회는 관리자 승인 사용자(`is_admin`).

### RPC

- 관리자 화면(private 본체 + public invoker 래퍼): `studio_create`, `studio_update_plan`, `studio_set_stage`, `studio_save_version`, `studio_restore_version`, `studio_submit_review`, `studio_decide`, `studio_register_asset`, `studio_add_mock_background`, `studio_list`, `studio_get`, `studio_is_publishable`, `studio_publish_check`, `studio_withdraw`, `studio_save_publish_plan`, `studio_cancel_publish_plan`
- 에이전트(service_role 전용): `agent_studio_get`(저장 경로 제외), `agent_studio_save_version`, `agent_studio_submit_review`
- 서버 검증(service_role 전용, Netlify 함수만 사용): `svc_studio_asset_target`, `svc_studio_asset_verified`
- 역할: viewer 조회 / editor 의뢰·편집·업로드·검수·발행 준비 / admin 결정·취소·철회·저장 객체 삭제.

## 5. 검수 정책과 승인 게이트

검수 9개 항목(0~100): 한글 텍스트, 가독성·타이포그래피·레이아웃, 브랜드 일관성, 규격, 사진·치과 해부학, 의료광고 준수, 채널 적합성, 가격·조건 원문 일치, 최종 시각 검수.

**서버가 판정**합니다(`private.studio_review_total` · `studio_review_shortfalls`).
- 총점 = 9개 항목 평균(소수 1자리). 보낸 총점은 확인용이며 0.5점 넘게 다르면 거부. 저장되는 총점은 서버 계산값.
- 합격 조건: 평균 ≥ `quality.criteria.pass_score`(현재 85) · 핵심 항목(한글·의료광고·가격 원문) ≥ 90 · 나머지 항목 ≥ 60 · 치명 결함(severity `fatal`/`block`) 없음 · 해당 버전 서버 검사 통과. 하나라도 어긋난 "합격" 제출은 **모순된 합격**으로 거부(불합격 제출은 언제나 가능). 90·60 은 설정 `critical_min`·`criterion_min` 이 있으면 그 값을 쓰며, 이번 작업에서 운영 설정은 바꾸지 않았습니다.

승인(`studio_decide` approve)은 아래를 **모두** 만족할 때만(`private.studio_gate`):
1. 현재 버전·검수 단계, 서버 검사 통과(필수 문구·가격 원문, 금지 표현·의뢰 금지 사항 없음, 규격), 모의 자산 없음
2. **참조 자산 무결성**: 등록 당시와 같은 저장 객체(id·eTag·크기·MIME) + 서버 SHA-256 검증(`server_verified`)
3. 작성자가 아닌 서로 다른 검수자 2명 이상이 위 기준으로 합격, 그중 **AI 1명 이상 + 사람 1명 이상**(에이전트는 레이아웃·문구만 받고 이미지 파일은 받지 않으므로 실제 렌더 결과 시각 검수는 사람이 해야 함)
4. 불합격 검수 없음

승인 시 버전 잠금 + `approvals` 기록 + 불변 매니페스트 생성.

### 검수자 신원

- 사람 검수: 로그인 사용자(editor 이상), 자기 버전 검수 거부, 중복 거부.
- 에이전트 검수: `agent_studio_*`(service_role) 경유, `private.collab_agent` 로 신원 확인. 운영 설정 `require_verified_identity` 를 켜면 토큰 게이트웨이를 거치지 않은 호출은 거부됩니다(테스트 확인). 현재 게이트웨이(`/api/agent`) 허용 동작에는 studio 동작이 없으므로, 켜는 경우 에이전트 검수는 막힌 상태(실패 시 닫힘)가 됩니다 — 게이트웨이 확장은 2-B 코드 변경이라 별도 승인 후 진행.

## 6. 승인·발행 무결성 (실패 시 닫힘)

- **발행 판정** `studio_publish_check`/`studio_is_publishable`: 승인 단계 · 현재 버전 잠금 · 승인 기록 · 철회되지 않은 매니페스트 · 매니페스트 해시 재계산 일치 · 본문 해시 재계산 일치 · 매니페스트의 모든 자산이 같은 저장 객체이고 `server_verified` · 불합격 검수 없음. 어떤 확인이든 실패하거나 오류가 나면 `false`.
- **저장 객체 보호**(storage.objects 정책)
  - 업로드: editor 이상, `<content_id>/<uuid>.<png|jpg|webp>`, 진행 중 제작 건, **이미 등록된 경로 재생성 불가**.
  - 수정·이동·덮어쓰기(update): 정책 없음 = 불가.
  - 삭제: admin 이상 + (미등록 고아 객체) 또는 (취소·반려·철회된 건이면서 철회되지 않은 매니페스트가 참조하지 않는 자산). **진행 중·승인 건의 등록 자산(잠금 원본 포함)은 삭제 불가.**
  - 서비스 키 등으로 정책을 우회해 삭제·교체·같은 경로 재생성이 일어나도 객체 id·eTag 가 달라지므로 승인 게이트·발행 판정이 닫힙니다(테스트 확인).
- **SHA-256**: 브라우저 값은 "신고값"일 뿐입니다. Netlify 함수 `POST /api/studio-asset-verify`(editor 이상 로그인 토큰, 30회/분)가 서비스 키로 원본을 내려받아(최대 15MB, ETag 필수·일치, 크기 일치) SHA-256 과 매직 바이트 형식을 계산하고 `svc_studio_asset_verified` 에 기록합니다. DB 는 객체가 등록 당시와 같은지 다시 확인하고 해시·형식이 신고값과 같을 때만 `server_verified`, 다르면 `mismatch`. 업로드 직후 자동 호출되며 실패하면 화면의 "서버 검증" 버튼으로 다시 실행합니다.
- **PNG 내부 적재 진입점**: `POST /api/studio-asset-ingest`(editor 이상 토큰, 10회/분). 본문 `{content_id, sha256, fixture_id?, png_base64?, role?}`. **비환자 근거는 서버 허용 목록**(`ingestFixtures.ts`의 합성 PNG). 목록 밖 바이트는 403 `FIXTURE_NOT_APPROVED`(Storage·등록 0회), 추가는 관리자 승인 후 코드로. 통과 시 #26 코어(사용자 토큰·RLS) 적재 → `verifyAsset` 이 `server_verified` 일 때만 200 `{asset_id, …, verification}`.
  - 운영 실제 시험(관리자 승인·배포 후): ① token 을 `read -rs T` ② 시험 의뢰 id 를 `CID` ③ 본문은 표준입력: `printf '{"content_id":"%s","fixture_id":"w2-synthetic-gray-8x8","sha256":"da8c6a6c73ec7901ba90ec48adf2bf1ea6a8e2f9bd0751620240df2b41749ae9"}' "$CID" | curl -sS -X POST https://white2-ai-marketing.netlify.app/api/studio-asset-ingest -H @<(printf 'authorization: Bearer %s\n' "$T") -H 'content-type: application/json' --data-binary @-` ④ 200·`sha256_source=server_verified`·화면 "서버 검증됨" ⑤ 재전송 시 `reused: true`.
  - 대상 = **공식 시험 의뢰만**(`studio_create_test` 생성 시 연결 작업 `is_test`, 마이그레이션 `20261221000200`, 제목 접두어 무관). 적재 전 사용자 토큰으로 `studio_is_test`(DEFINER, viewer 이상 = 의뢰 읽기 범위): `true` 아니면 403 `NOT_TEST_CONTENT`, 401/403 → 403 `FORBIDDEN`, 기타 오류·깨진 JSON 502(Storage·등록 0회).
- **정당한 삭제·교체 순서**: 관리자 **승인 철회**(`studio_withdraw`: 철회 기록 → 발행 준비 전부 취소 → 단계 withdrawn) → 그 후에만 자산 삭제 가능 → 수정 단계에서 새 자산·새 버전 → 재검수 → 재승인(새 매니페스트).
- 렌더 결과: 매니페스트는 본문(레이아웃) 해시·렌더러 버전·페이지 순서·자산 지문을 고정합니다. 같은 렌더러·글꼴이면 같은 결과지만, 래스터 결과 파일 자체의 해시 고정(서버 렌더링·결과물 보관)은 발행 엔진 단계에서 추가합니다.

## 7. 이미지 생성 어댑터와 비용 가드 설계

- 화면 `src/lib/studio/imageAdapter.ts`(공급사 독립): 지금 동작하는 것은 `mockImageProvider` 뿐("MOCK · 실제 산출물 아님", 승인 불가).
- 서버 `netlify/lib/studio/imageProviders.ts`: `IMAGE_COST_GUARD_IMPLEMENTED = false`. 실제 공급사 4종은 환경변수 읽기·네트워크 호출 전에 차단. 키 등록 없음.
- 이미지 비용 가드(다음 단계, 미구현): 기존 `budget_reservations` 는 토큰 단가 기반이므로 별도 장 단위 예약 필요 — 공급사·모델·해상도별 장당 단가표(관리자 확인 값) → 작업당·일·월 한도(미설정 시 차단) → 예약 → dispatch → 정산, 응답 불명 시 과금 불확실·재호출 차단, 비상 정지 준수(2-B 규칙과 같은 흐름). 공급사별 학습 사용·워터마크·라이선스·의료광고 정책 확인 결과 기록. 관리자 승인 후 키 등록·실제 호출.

### 도구 비교 (참고용 — **공식 페이지 미확인**)

공식 가격·문서 페이지 접속이 실패(DNS 오류)하여 아래는 **검색 요약 기준·미확인**입니다. 계약·호출 전 공식 문서로 재확인해야 합니다.

| 도구 | 공식 API | 가격(미확인) | 특징·주의 |
|---|---|---|---|
| OpenAI 이미지 | 있음 | 토큰 기반, 수치 상충 | 편집·마스크 지원 |
| Google Gemini 이미지 | 있음 | 장당 약 $0.04~0.24 | 다양한 비율, SynthID 워터마크, 무료 등급 데이터 사용 가능 |
| Adobe Firefly | 기업 계약 | 미확인 | 면책은 별도 권한 |
| Stability | 있음 | 크레딧(3~8/장, 1크레딧=$0.01) | 매출 기준 라이선스 |
| Ideogram | 있음 | 장당 약 $0.008~0.20 | 텍스트 렌더링(한글은 자체 합성 원칙 유지) |
| Recraft | 있음 | 래스터 약 $0.035 | SVG 출력 |

10:7·2:1 기본 지원 공급사 미확인 → 근접 비율 생성 후 자체 렌더러 배치. 의료광고 관련 공급사 정책 전부 미확인.

## 8. 발행 준비 인터페이스 (Phase 5 연결용, 게시 없음)

- 대상 채널: 우선 `instagram_feed`·`instagram_story`·`facebook_page`·`threads`, 조건부 `google_business_profile`·`youtube_community`(저장 시 `CHANNEL_PERMISSION_UNVERIFIED` 경고).
- 저장 조건: 발행 판정 통과(승인·무결성), 게시 문구·해시태그·CTA 금지 표현 검사(공통 + 의뢰 금지 사항), 이미지 순서 = 1..N 순열, https 링크만, 예정 시각은 미래, 해시태그 30개·문구 2,200자 이하.
- 채널별 권장 비율(인스타 피드 1:1·4:5·1.91:1, 스토리 9:16 등)은 **공식 사양 재확인 필요**라 경고로만 표시.
- 스냅샷 `w2.publish_plan.v1` = 매니페스트 id·해시 + 채널·계정 표시 이름·지점·언어·문구·해시태그·링크·CTA·순서·예정 시각·규격 → `snapshot_sha256`. 발행 엔진은 게시 직전 발행 판정을 다시 통과해야 하며, 게시 상태·외부 게시 id 는 Phase 5 에서 추가.
- 화면: 콘텐츠 상세 → **게시 준비** 탭. 채널을 고르면 그 채널의 최근 발행 준비로 게시용 패키지(ZIP·게시글 복사)를 확인한다. 승인 전·철회 뒤에는 "검수용 초안" 띠가 든 이미지와 `[내부 초안]` 머리글이 붙은 문구만 나간다. 승인본 게시글은 버튼이든 글 칸 직접 복사든 복사 직전에 승인 상태를 다시 확인한다. 이미지 장수·글자 수 한도(`CHANNEL_LIMITS`)는 참고값이라 경고만 한다.
- 운영 계정 연결·실제 게시·자동 발행 활성화는 관리자 승인 후.

## 9. 테스트

| 종류 | 위치 | 내용 |
|---|---|---|
| DB·RLS | `supabase/tests/studio_test.sql`(68 항목) | 권한·워커 경계, 채널 범위(네이버·카카오 거부), 4:5·1.91:1, 단계·검사·모의, 서버 총점·모순 합격(핵심 0점·90 미만·치명 결함)·신원 강제, 자기·중복 검수, 사람 시각 검수 필요, 현재 버전 결정, 승인·매니페스트 불변, 발행 준비(채널·금지 표현·순서·https·스냅샷 불변), 저장소 경로·재등록·재생성 차단, 서버 검증(다른 객체 거부·viewer 거부·해시/형식 불일치), 교체·삭제·재생성 시 실패 시 닫힘, 승인 자산 삭제 불가, 철회 → 발행 불가·준비 취소 → 삭제 허용 |
| 단위 | `tests/studio.test.ts`(34) | 금지어·채널·권장 비율·검수 정책 SQL↔TS 일치, 렌더·어댑터, 서버 검증(해시 계산·ETag·크기·상한·404·환경변수 미사용) |
| E2E(로컬 DB) | `tests/e2e/studio.e2e.ts`(7) | 화면 검사 = 서버 검사, 전체 흐름(모의 차단 → 수정 → 모순 합격 거부 → 교차 검수 → 승인·매니페스트 → 발행 준비 → 철회) |
| 화면 | Playwright(세션 내) | 29 항목: 목록·편집기·게이트·서버 정책 안내·모순 합격 차단·발행 준비(채널 6종, 네이버·카카오·TikTok 없음)·역할별 버튼·모바일 |
| Netlify 빌드 | `netlify build --offline` + `verify:functions` | `studio-asset-verify` = POST 전용 경로, 30회/분, 예약 없음 |
| 적용 확인 SQL | `supabase/snippets/check_content_studio.sql` | 12행 모두 true(로컬 새 DB 확인) |

### 미검증 (배포 전 확인 필요)

- 실제 Supabase Storage: storage.objects 에 SQL Editor 로 정책 생성 가능 여부, `metadata.eTag`·`size`·`mimetype` 실제 값 형식, 인증 다운로드 응답의 ETag 헤더가 `metadata.eTag` 와 같은 형식인지, 서비스 키 종류(레거시 JWT/신규 secret)별 저장소 인증 헤더
- 실제 PostgREST 경유 RPC, Netlify 함수 실제 동작(로컬은 모의 fetch)
- 글꼴 차이(사용자 기기 한글 글꼴), 이미지 공급사 공식 가격·약관·의료광고 정책
- 채널별 권장 비율·문구 한도의 공식 사양

## 10. 운영 적용 절차 (관리자 승인 후에만)

1. GPT 재검수 통과 → 관리자 승인
2. Netlify 자동 게시 잠금
3. 개발 브랜치를 main 에 병합
4. Supabase SQL Editor 에서 `20261211000100_content_studio.sql` **1회** 실행(기존 마이그레이션 재실행 금지)
5. `check_content_studio.sql` 12행 + `check_collab_automation.sql` + `check_collab_scheduler.sql` 모두 true, Security Advisor 신규 경고 확인
6. 새 배포 수동 게시
7. **실제 Storage 검증(시험 건 1개, 모의·내부 이미지만)**: 시험 의뢰 → 시설 사진(환자·의료진 없음) 업로드 → 화면 "서버 검증됨" 확인(`/api/studio-asset-verify` 동작·ETag 일치) → editor 로 같은 경로 재업로드 시 거부 → admin 으로 진행 중 자산 삭제 시 거부 확인 → 시험 건 취소 후 삭제 허용 확인. 실패하면 9단계 롤백
8. 잠금 해제

### 롤백

- 화면(이전 배포 복원): Netlify → 사이트 → Deploys → 직전 운영 배포(main `a788b98`) 선택 → "Publish deploy". 자동 게시가 잠겨 있으면 다음 main 커밋이 덮어쓰지 않습니다. 새 함수 `studio-asset-verify` 도 함께 빠집니다.
- DB: `supabase/rollback/20261211000100_content_studio_rollback.sql` 을 SQL Editor 에 통째로 붙여 1회 실행(한 트랜잭션, 실패 시 전체 취소).
  - 근거: 적용 직전 운영 DB 읽기 전용 조회(4개 테이블 정책·권한, storage 버킷·정책 0개, studio 객체 0개). 운영↔main 마이그레이션 지문 비교 결과 차이는 Phase 1 함수 8개의 줄바꿈(CRLF)과 2-B 테이블 4개의 service_role 권한(운영이 더 좁음)뿐이며 3-A 대상 객체와 무관.
  - 로컬 검증: main 마이그레이션 DB → 3-A 적용 → 전체 테스트 데이터 생성 → 롤백 → 적용 전 지문(함수·정책·권한·열·트리거·제약) **완전 일치**, 기존 행·감사 로그 보존, 롤백 후 재적용 가능.
  - 버킷에 파일이 남아 있으면 중단합니다(Storage 화면에서 먼저 삭제). studio 테이블·추가 열 데이터는 사라지므로 실제 제작 데이터가 생긴 뒤에는 먼저 백업.
- 순서: 화면을 먼저 이전 배포로 되돌린 뒤 DB 롤백(새 화면이 없는 함수를 부르지 않도록).

## 11. 지시 1개 자동 제작 (2026-12-23, 마이그레이션 `20261223000300_studio_campaign.sql`)

화면: `/content-studio` 맨 위 "지시 하나로 만들기". 새 실행 엔진 없이 기존 자동 협업 워커와 Content Studio 를 잇는다.

```
지시 → [GPT 카드 문구 | Claude 게시글] 동시 등록 → 서로 검수 → 서버 검사·조립(버전 저장)
     → 최종 점검(Claude 9개 항목 → GPT 재검수) → 승인·잠금 → 게시 준비 저장 → (업로드: 미연동)
미달 → 의견을 붙여 AI 가 재제작(최대 3회차) → 그래도 미달·병원 판단 필요 → 멈춤 + 알림 → 관리자 답변 → 재개
```

- 진행: `work_tasks` 상태 변경 트리거(`private.campaign_advance`). 비용·정지·한도는 기존 워커 설정(`automation.worker`, `budget.limits`)을 그대로 따른다.
- 서버 검사: 금지 표현, 지시에 없는 금액·비율, 연락처·주민번호 형태, 필수·가격 문구 원문, 장수, 글자 수(실제 렌더러에서 겹침·잘림이 없는 한도 — `tests/studio-campaign.test.ts`).
- 교차 검수 기록(정해진 AI 가 제작, 상대 AI 가 통과)이 없는 완료는 통과로 보지 않는다. 편집자가 재지시하거나 사람이 하위 작업에 지시를 더하면 위임이 풀려 관리자 승인으로 돌아간다. 3시간 넘게 멈춘 작업은 워커 실행 때 보고한다.
- AI 승인 범위: admin 이상이 "제 승인 없이 게시 준비까지"를 선택한 건 + 사진·이미지 자산 없는 문자 카드만. 승인 기록은 `requested_by_actor=agent`, `decided_by=null` 로 남긴다(사람 승인으로 적지 않음). 그 외 모든 건의 `studio_gate`(사람 시각 검수 포함)는 그대로다.
- 한계: AI 는 문구·배치 데이터를 검수하며 완성 이미지를 보지 않는다. 사진·AI 이미지 없음. 의료광고 사전심의 대상 여부는 판정하지 않는다(업로드 연동 전 병원 확인 필요).
- AI 단톡방의 결론으로도 시작됩니다(docs/AI_ROOM.md "결론 → 자동 제작"). 그때 결론은 `studio_campaigns.brief` 에 따로 담겨 금액 검사의 근거가 되지 않습니다.
- 멈추기: 화면 "중단"(admin), 또는 비상 정지. 기능 전체 해제는 `drop trigger work_tasks_campaign on public.work_tasks`.
