const RESULTS: Record<string, string> = {
  connected: 'TikTok 인증 절차가 끝났습니다. 상태 확인으로 결과를 확인하십시오.',
  denied: 'TikTok 에서 권한 허용이 취소되었거나 거부되었습니다.',
  state_invalid: '인증 요청이 만료되었거나 이미 사용되었습니다. 같은 브라우저에서 다시 시작하십시오.',
  session_ended: '인증 도중 관리자 로그인이 종료되었습니다. 로그인 후 다시 시작하십시오.',
  account_mismatch: '승인된 계정이 아니어서 저장하지 않았습니다. 상태 확인에서 거부된 계정을 볼 수 있습니다.',
  scope_missing: '계정 확인 권한(user.info.basic)이 허용되지 않아 저장하지 않았습니다.',
  provider_error: 'TikTok 응답을 확인하지 못해 저장하지 않았습니다. 다시 시도하십시오.',
  store_unavailable: '연결 저장소 오류로 저장하지 못했습니다.',
  not_configured: '미연동: TikTok Sandbox 서버 설정이 없습니다.',
  failed: 'TikTok 인증에 실패했습니다. 다시 시도하십시오.',
};

/** 콜백 주소의 결과 코드 → 안내 문구. 등록되지 않은 값은 표시하지 않는다. */
export function tiktokResult(search: string): string | null {
  const code = new URLSearchParams(search).get('tiktok');
  return code && Object.hasOwn(RESULTS, code) ? RESULTS[code] : null;
}
