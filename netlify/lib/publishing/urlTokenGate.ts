/**
 * debug_token 은 토큰을 주소(input_token)로만 받는다. Netlify 로그·추적에서 주소가 가려지는 것을 확인하기 전에는 false 로 두며,
 * 이때 Facebook·Threads 확인은 외부 호출 없이 끝난다. 켜려면 마스킹 확인 근거와 함께 코드 변경·검수를 거친다(환경변수로 켤 수 없음).
 */
export const URL_TOKEN_CHECK_ENABLED: boolean = false;
