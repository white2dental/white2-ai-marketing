# Google Ads 읽기 전용 계정 확인 (미연동)

`netlify/lib/ads/googleAdsAccount.ts` 는 국내 계정 1개의 ID·이름·통화·시간대를 읽는 서버 코어다. **아직 이 코드를 부르는 함수·화면·환경변수가 없고, 실제 Google 호출은 0회다.** 시험은 전부 모의 응답이다.

## 1. 고정된 경계

| 항목 | 값 |
|---|---|
| 요청 | `POST https://googleads.googleapis.com/v26/customers/7035283945/googleAds:search` 1회 (검색이며 변경 아님) |
| 광고 계정 | 703-528-3945 |
| 관리자 계정(`login-customer-id`) | 493-783-2817 |
| GAQL | `customer.id`, `descriptive_name`, `currency_code`, `time_zone` 만 |
| 인증 | 서버가 넘긴 OAuth access token (`Authorization` 헤더). `developer-token` 헤더는 보내지 않음 |

계정·URL·쿼리를 인자로 받지 않으며 변경(mutate) 요청 코드가 없다. 토큰이 없으면 호출하지 않는다. 리다이렉트 거부, 8초 제한, 재시도 없음. 오류는 고정 코드로만 돌려주고 공급사 원문은 버린다.

`https://www.googleapis.com/auth/adwords` 는 읽기와 쓰기를 함께 허용한다. 코드 경계만으로는 유출된 토큰의 쓰기를 막지 못하므로 **토큰을 받는 Google 사용자를 읽기 전용 역할로 두는 것이 필수**다.

## 2. 실제 연결 순서 (관리자 승인 후)

1. Google Cloud 콘솔 접근 제한을 해소하고, 사용할 프로젝트에서 Google Ads API 를 사용 설정한다.
2. 그 프로젝트의 Google Ads API Overview 화면에서 접근 등급을 확인한다. 기본 Test 등급은 시험 계정만 조회할 수 있어 **Explorer 이상**을 신청해야 한다. 등급은 OAuth 클라이언트를 만든 프로젝트에 적용된다.
3. Google Ads 의 액세스 및 보안에서 연결용 Google 사용자의 역할이 **읽기 전용**인지 확인한다. 이 사용자가 다른 경로로 표준·관리자 역할을 갖고 있지 않아야 한다.
4. 같은 프로젝트에서 OAuth 동의 화면과 웹 클라이언트를 만들고 `adwords` 범위를 등록한다.
5. 별도 작업(PR)으로 토큰 발급·암호화 보관·갱신과 관리자 전용 호출 함수를 만든다. 환경변수 이름도 그때 정한다. 비밀 값은 Netlify 서버 환경변수에만 두고 `VITE_` 에는 넣지 않는다.
6. 배포 승인 후 1회 조회해 결과 코드를 확인한다. 그 전에는 화면에 "연결됨"으로 표시하지 않는다.

## 3. 결과 코드

| 코드 | 뜻과 조치 |
|---|---|
| `ACCOUNT_MATCHED` | 고정 계정을 읽음. 읽기 전용 역할의 증명은 아니므로 3번을 따로 확인 |
| `NOT_CONFIGURED` | 토큰 없음 |
| `TOKEN_INVALID` / `SCOPE_INSUFFICIENT` | 토큰 만료·무효 / `adwords` 범위 없음 |
| `API_ACCESS_NOT_APPROVED` | Cloud 프로젝트가 운영 계정 조회 등급이 아님(2번) |
| `API_DISABLED` | 프로젝트에서 API 가 꺼져 있거나 권한 없음(1번) |
| `PERMISSION_DENIED` | 사용자가 계정에 접근할 수 없음(3번) |
| `ACCOUNT_NOT_ENABLED` / `ACCOUNT_MISMATCH` | 계정 비활성 / 다른 계정 응답 |
| `RATE_LIMITED` · `API_UNAVAILABLE` · `API_UNREACHABLE` · `API_ERROR` · `BAD_RESPONSE` | 한도 초과 · 공급사 장애 · 연결 실패 · 기타 오류 · 예상과 다른 응답 |

## 4. 공식 문서와 확인 범위

작성한 세션에서는 developers.google.com 이 네트워크 정책으로 차단되어 **원문을 열지 못했고, 검색 요약으로만 대조했다**(2026-12-26). 실제 연결 전에 아래 원문을 확인한다.

- [Developer token](https://developers.google.com/google-ads/api/docs/api-policy/developer-token): 2026-09-09 폐지, 등급은 Cloud 프로젝트로 이동
- [Access levels](https://developers.google.com/google-ads/api/docs/api-policy/access-levels): Test·Explorer·Basic·Standard
- [Access model](https://developers.google.com/google-ads/api/docs/oauth/access-model): 사용자 역할과 관리자 계정 경유. **요약으로도 확인하지 못함**
- [Reporting example](https://developers.google.com/google-ads/api/docs/reporting/example), [REST Search](https://developers.google.com/google-ads/api/rest/common/search): 요청 형식. 응답 본문 형식은 요약에 없어 미확인
- [AuthorizationError v25](https://developers.google.com/google-ads/api/reference/rpc/v25/AuthorizationErrorEnum.AuthorizationError): `CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION`. v26 목록에도 있는지 확인 필요
