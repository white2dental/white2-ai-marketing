# GPT 개발 승인 의사 위임 (1단계 DB, 잠김)

- **추적**: `collab_decide_approval`(admin JWT)은 승인·작업·메시지·감사만 쓴다. `done`은 `svc_devloop_poll` 대상이 아니고 코드·CI 에 병합·게시 호출이 없다. `changes_requested`는 재발사되므로 위임하지 않는다. 확인 실패: 운영 DB webhook, GitHub 보호 규칙, Netlify 잠금.
- **잠금**: `private.devintent_ready()`가 false 라 토큰 발급과 기록이 모두 `VERIFIER_NOT_READY`. 설정·service_role 로 열 수 없고 새 마이그레이션으로만 연다.
- **한계**: DB 의 값 비교는 서버 재검증의 증거가 아니다(service_role 은 검수 기록을 읽고 쓸 수 있다). 의사 기록은 `done`·병합을 바꾸지 않는다.
- **다음**: ② owner UI + 수신 API. 서버가 GitHub 에서 base·diff 해시·CI 실행을 **직접 구해** 넘겨야 한다. 사전 확인 응답은 이 값을 주지 않으므로 `claude/devloop-00498be7-stage2` 초안(응답 `target` 재사용)은 그대로 쓸 수 없다. 이 경로가 검수·병합된 뒤에만 잠금을 연다. ③ 자동 승인·병합은 보호 규칙·Netlify 잠금을 서버가 확인할 때만.
- **owner 조치**: 지금은 이 PR 승인 하나. 켜기 화면은 ②에서 https://white2-ai-marketing.netlify.app/collaboration/automation 에 생긴다.
