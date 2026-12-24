const RESULTS: Record<string, string> = {
  connected: 'TikTok 인증 절차가 끝났습니다. 상태 확인으로 결과를 확인하십시오.',
  identified: '계정 확인이 끝났습니다. 받은 권한은 바로 철회했고 저장하지 않았습니다. 상태 확인을 눌러 본인 계정인지 확정하십시오.',
  revoke_unconfirmed: '받은 권한이 철회됐는지 확인하지 못해 계정을 기록하지 않았습니다. 토큰은 저장하지 않았습니다. TikTok 앱 설정에서 이 앱의 권한을 해제한 뒤 다시 확인하십시오.',
  identify_in_progress: '다른 계정 확인이 끝나지 않아 계정을 기록하지 않았습니다. 2분 뒤 다시 확인하십시오.',
  already_confirmed: '이미 확정된 계정이 있어 바꾸지 않았습니다.',
  denied: 'TikTok 에서 권한 허용이 취소되었거나 거부되었습니다.',
  state_invalid: '인증 요청이 만료되었거나 이미 사용되었습니다. 같은 브라우저에서 다시 시작하십시오.',
  session_ended: '인증 도중 관리자 로그인이 종료되었습니다. 로그인 후 다시 시작하십시오.',
  account_mismatch: '승인된 계정이 아니어서 저장하지 않았습니다. 상태 확인에서 거부된 계정을 볼 수 있습니다.',
  scope_missing: '계정 확인 권한(user.info.basic)이 허용되지 않아 저장하지 않았습니다.',
  scope_excess: '요청하지 않은 권한이 함께 허용되어 저장하지 않았습니다.',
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
