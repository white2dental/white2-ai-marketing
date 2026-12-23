import { fmtDateTime } from '../../lib/format';
import type { SnsChannel } from '../../services/snsConnectionService';

const APPS = 'https://developers.facebook.com/apps/';

/** debug_token 은 토큰을 주소(input_token)로만 받는다 */
const URL_TOKEN = '확인할 때 Meta 로 보내는 주소에 토큰이 들어갑니다. Netlify 로그·추적에서 주소가 가려지는지 먼저 확인하십시오.';

/** 공식 요건 요약(상세·출처: docs/SNS_CONNECTIONS.md) */
export const SNS_GUIDE: Record<SnsChannel, { name: string; account: string; caution?: string; steps: { text: string; href?: string }[] }> = {
  instagram: {
    name: 'Instagram',
    account: '프로페셔널(비즈니스·크리에이터) 계정 필요. 토큰 60일, 만료 전 갱신 필요',
    steps: [
      { text: 'Meta 앱 열기 → Instagram → API setup with Instagram login', href: APPS },
      { text: '병원 계정으로 instagram_business_basic, instagram_business_content_publish 권한의 장기 토큰 발급' },
    ],
  },
  facebook: {
    name: 'Facebook Pages',
    account: '병원 페이지의 콘텐츠 작성 권한이 있는 사용자(또는 시스템 사용자) 토큰과 대상 페이지 ID 필요',
    caution: URL_TOKEN,
    steps: [
      { text: 'Meta 앱 열기 → Facebook 로그인·페이지 API 사용 설정', href: APPS },
      { text: 'pages_show_list, pages_read_engagement, pages_manage_posts 권한의 장기 토큰 발급(페이지 ID를 모르면 토큰만 먼저 등록하면 이 화면이 후보를 보여 줌)' },
    ],
  },
  threads: {
    name: 'Threads',
    account: '앱의 Threads 테스터로 등록된 병원 계정 필요. 토큰 60일, 만료 전 갱신 필요',
    caution: URL_TOKEN,
    steps: [
      { text: 'Meta 앱 열기 → Threads API 사용 사례 추가 → 병원 계정을 Threads 테스터로 등록·수락', href: APPS },
      { text: 'threads_basic, threads_content_publish 권한의 장기 토큰 발급' },
    ],
  },
};

const CODE_LABELS: Record<string, string> = {
  OK: '계정과 게시 권한을 공식 API로 확인했습니다(게시하지 않음)',
  NOT_CONFIGURED: '토큰이 등록되지 않았습니다',
  TOKEN_EXPIRED: '토큰이 만료되었습니다. 다시 발급하십시오',
  TOKEN_INVALID: '토큰이 유효하지 않습니다. 다시 발급하십시오',
  PERMISSION_DENIED: '권한이 없어 거부되었습니다',
  PERMISSION_MISSING: '필요한 권한이 빠져 있습니다',
  PAGE_NOT_SELECTED: '대상 페이지 ID를 등록하십시오',
  PAGE_NOT_FOUND: '등록한 페이지 ID가 이 토큰의 페이지 목록에 없습니다',
  PAGE_TASK_MISSING: '이 페이지의 콘텐츠 작성 권한이 없습니다',
  PAGE_PERMISSION_MISSING: '이 페이지에는 아래 권한이 허용되지 않았습니다. 토큰 발급 때 이 페이지를 선택하십시오',
  PAGE_PERMISSION_UNKNOWN: '페이지별 권한 범위를 공식 API 응답에서 확인하지 못했습니다',
  PAGE_LIST_INCOMPLETE: '페이지 목록을 끝까지 읽지 못해 대상 페이지를 확인하지 못했습니다',
  NO_PUBLISHABLE_PAGE: '게시 권한이 있는 페이지가 없습니다',
  NO_PAGES: '이 토큰으로 관리하는 페이지가 없습니다',
  RATE_LIMITED: '호출 한도를 넘었습니다. 잠시 뒤 다시 확인하십시오',
  API_UNREACHABLE: '공식 API가 응답하지 않습니다',
  API_UNAVAILABLE: '공식 API 서버 오류입니다',
  BAD_RESPONSE: '공식 API 응답 형식을 확인할 수 없습니다',
};
export const snsCodeLabel = (code: string) => CODE_LABELS[code] ?? '확인하지 못했습니다';

export const snsExpiryLabel = (v: string | null) => (v === null ? '확인 불가(발급일 기준으로 관리)' : v === 'never' ? '만료일 없음' : fmtDateTime(v));
