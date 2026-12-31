import { fmtDateTime } from '../../lib/format';
import type { SnsChannel } from '../../services/snsConnectionService';

const APPS = 'https://developers.facebook.com/apps/';
export const SNS_GUIDE: Record<SnsChannel, { name: string; account: string; steps: { text: string; href?: string }[] }> = {
  instagram: { name: 'Instagram', account: '국내 공식 계정 · Unified Login 읽기 전용', steps: [{ text: '기존 Meta 통합 로그인 연결을 확인하십시오', href: APPS }] },
  facebook: { name: 'Facebook Pages', account: '국내 공식 페이지 전용 토큰 · 기존 게시물 재조회', steps: [{ text: '기존 페이지 콘텐츠 권한과 전용 토큰을 확인하십시오', href: APPS }] },
  threads: { name: 'Threads', account: '공식 계정 · 기존 게시물 재조회', steps: [{ text: '기존 Threads 앱 권한을 확인하십시오', href: APPS }] },
  ads: { name: 'Meta 광고 계정', account: '기존 국내 광고 계정 상태만 조회(광고 집행 없음)', steps: [
    { text: '광고 읽기(ads_read) 권한과 국내 광고 계정이 할당된 광고 전용 토큰을 준비하십시오', href: 'https://developers.facebook.com/docs/business-management-apis/system-users/' },
    { text: '광고 전용 토큰은 광고 확인에만 쓰입니다. 등록하지 않으면 기존 통합 토큰을 사용하며, Instagram에 쓰는 통합 토큰은 바꾸지 마십시오' },
  ] },
};
const CODE_LABELS: Record<string, string> = {
  READ_VERIFIED: '계정 읽기 확인 성공(게시 권한·토큰 만료 별도 확인)',
  NOT_CONFIGURED: '토큰이 등록되지 않았습니다',
  TOKEN_EXPIRED: '토큰이 만료되었습니다. 다시 발급하십시오',
  TOKEN_INVALID: '토큰이 유효하지 않습니다. 다시 발급하십시오',
  PERMISSION_DENIED: '권한이 없어 거부되었습니다',
  ACCOUNT_MISMATCH: '승인된 국내 대상과 일치하지 않습니다',
  ACCOUNT_LIST_INCOMPLETE: '대상 계정을 확인하지 못했습니다(목록 미완료)',
  URL_TOKEN_BLOCKED: '연결 확인을 막아 두었습니다',
  RATE_LIMITED: '호출 한도를 넘었습니다. 잠시 뒤 다시 확인하십시오',
  API_UNREACHABLE: '공식 API가 응답하지 않습니다',
  API_UNAVAILABLE: '공식 API 서버 오류입니다',
  BAD_RESPONSE: '공식 API 응답 형식을 확인할 수 없습니다',
};
export const snsCodeLabel = (code: string) => CODE_LABELS[code] ?? '확인하지 못했습니다';
export const snsExpiryLabel = (v: string | null) => (v === null ? '확인 불가(발급일 기준으로 관리)' : v === 'never' ? '만료일 없음' : fmtDateTime(v));
const AD_STATUS: Record<number, string> = { 1: '활성', 2: '비활성', 3: '미정산', 7: '위험 검토 중', 8: '정산 대기', 9: '유예 기간', 100: '종료 대기', 101: '종료' };
export const adStatusLabel = (v: number) => AD_STATUS[v] ?? '상태 코드 ' + v;
