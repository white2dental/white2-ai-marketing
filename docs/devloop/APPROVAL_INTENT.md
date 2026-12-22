# GPT 개발 승인 의사 위임 (1단계 DB, 기본 OFF)

- **추적**: `collab_decide_approval`(admin JWT)은 승인·작업·메시지·감사만 쓴다. `done`은 `svc_devloop_poll` 대상이 아니고 코드·CI 에 병합·게시 호출이 없다. `changes_requested`는 재발사되므로 위임하지 않는다. 확인 실패: 운영 DB webhook, Netlify 잠금.
- **한계**: 의사 기록은 `done`·병합을 바꾸지 않는다. service_role 은 검수 기록을 쓸 수 있다(기존 신뢰 경계).
- **다음**: ② owner UI + 수신 API(GitHub 실시간 재확인) ③ 자동 승인·병합은 main 우회 목록·Netlify 잠금을 서버가 확인할 때만.
- **owner 조치**: 지금은 이 PR 승인 하나. ② 적용 뒤 https://white2-ai-marketing.netlify.app/collaboration/automation 에서 켜고 토큰을 GPT 연결 비밀에 저장.
