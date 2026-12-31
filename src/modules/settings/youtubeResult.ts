export const VERIFIED = 'CHANNEL_VERIFIED_NOT_CONNECTED';
export const UPLOAD_SAVED = 'UPLOAD_GRANT_SAVED';
export const CONFIRM = 'CONFIRM_REQUIRED';

const EXPIRED = '인증 요청이 만료되었거나 이미 사용되었습니다. 같은 브라우저에서 다시 시작하십시오.';
const RESULTS: Record<string, string> = {
  [CONFIRM]: 'Google 동의가 끝났습니다. 공식 채널인지 확인하는 중입니다…',
  [VERIFIED]: '공식 채널 계정이 맞습니다. 받은 권한 정보는 저장하지 않았으므로 아직 연동된 상태는 아닙니다.',
  [UPLOAD_SAVED]: '공식 채널의 비공개 업로드 권한을 저장했습니다. 아래 "YouTube 비공개 시험 업로드"에서 계속하십시오. 아직 업로드한 것은 없습니다.',
  UPLOAD_GRANT_NOT_SAVED: '공식 채널은 맞지만 업로드 권한을 저장하지 못했습니다. 업로드 저장소를 확인한 뒤 다시 시작하십시오.',
  UPLOAD_LOCKED: '업로드가 잠겨 있어 권한을 받지 않았습니다.',
  NOT_CONFIGURED: '미연동: YouTube OAuth 서버 설정이 없습니다.',
  STATE_STORE_NOT_CONFIGURED: '미연동: 인증 저장소 설정이 없습니다.',
  STATE_STORE_UNREACHABLE: '인증 저장소 오류로 확인하지 못했습니다.',
  STATE_INVALID: EXPIRED,
  STATE_EXPIRED: EXPIRED,
  STATE_ALREADY_USED: EXPIRED,
  ADMIN_SESSION_INVALID: '인증을 시작한 로그인과 지금 로그인이 다릅니다. 다시 시작하십시오.',
  ADMIN_CHECK_UNREACHABLE: '관리자 로그인을 확인하지 못했습니다. 다시 시작하십시오.',
  CONSENT_DENIED: 'Google 에서 권한 허용이 취소되었거나 거부되었습니다.',
  CODE_INVALID: 'Google 응답이 올바르지 않습니다. 다시 시작하십시오.',
  TOKEN_EXCHANGE_FAILED: 'Google 인증을 마치지 못했습니다. 다시 시작하십시오.',
  SCOPE_MISMATCH: '요청한 권한과 다르게 허용되어 중단했습니다. 동의 화면의 권한 항목을 모두 선택했는지 확인하십시오.',
  CHANNEL_LOOKUP_FAILED: '채널 정보를 읽지 못했습니다. 다시 시작하십시오.',
  CHANNEL_EMPTY: '인증된 Google 계정에서 소유한 YouTube 채널이 조회되지 않았습니다. YouTube Studio에 초대된 관리자 권한만으로는 API를 사용할 수 없을 수 있습니다. 공식 채널 소유 계정으로 확인하십시오.',
  CHANNEL_MULTIPLE: 'Google이 여러 채널을 반환해 공식 채널을 하나로 확정하지 못했습니다. 공식 채널의 브랜드 계정을 선택하십시오.',
  CHANNEL_PAGINATED: 'Google 응답에 추가 채널 페이지가 있어 공식 채널을 하나로 확정하지 못했습니다. 공식 채널의 브랜드 계정을 선택하십시오.',
  CHANNEL_RESPONSE_INVALID: 'Google 채널 응답 형식이 올바르지 않아 확인을 중단했습니다. 관리자에게 확인을 요청하십시오.',
  CHANNEL_NOT_APPROVED: '공식 채널(@white_e)이 아닙니다. 공식 채널의 계정을 선택해 다시 시작하십시오.',
};

/** 결과 코드 → 안내 문구. 등록되지 않은 값은 null */
export const youtubeMessage = (code: string | null): string | null => (code && Object.hasOwn(RESULTS, code) ? RESULTS[code] : null);

/** 주소의 결과 코드. 성공은 서버 응답(POST)으로만 오므로 주소에 적힌 성공 값은 무시한다. */
export function youtubeReturnCode(search: string): string | null {
  const code = new URLSearchParams(search).get('youtube_oauth');
  return code !== VERIFIED && code !== UPLOAD_SAVED && youtubeMessage(code) ? code : null;
}
