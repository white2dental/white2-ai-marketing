import { requireSupabase } from '../lib/supabase';

/** null = 숨김·미제공(0 이 아님) */
export interface YouTubeStats {
  fetched_at: string;
  channel: { id: string; title: string; subscribers: number | null; views: number | null; videos: number | null };
  recent: { id: string; title: string; published_at: string; views: number | null; likes: number | null; comments: number | null }[];
}

export const YOUTUBE_STATS_ERRORS: Record<string, string> = {
  NOT_CONFIGURED: '미연동: YouTube API 키(YOUTUBE_DATA_API_KEY)가 서버에 등록되지 않았습니다.',
  KEY_INVALID: 'API 키가 올바르지 않습니다. Google Cloud 의 키와 서버 설정을 대조하십시오.',
  KEY_RESTRICTED: 'API 키 제한 설정 때문에 거부되었습니다. YouTube Data API v3 전용 제한과 실제 서버 송신 경로를 확인하십시오. 기존 보안 제한은 임의로 해제하지 마십시오.',
  API_DISABLED: 'Google Cloud 프로젝트에서 YouTube Data API v3 가 꺼져 있습니다.',
  QUOTA_EXCEEDED: 'YouTube 조회 한도를 넘었습니다. 나중에 다시 확인하십시오.',
  API_UNREACHABLE: 'YouTube 가 응답하지 않습니다.',
  API_UNAVAILABLE: 'YouTube 서버 오류입니다.',
  API_ERROR: 'YouTube 가 요청을 거부했습니다.',
  BAD_RESPONSE: 'YouTube 응답 형식을 확인할 수 없습니다.',
  CHANNEL_NOT_FOUND: '공식 채널을 찾지 못했습니다.',
  AUTH_UNREACHABLE: '관리자 로그인을 확인하지 못했습니다.',
  forbidden: '관리자(admin) 이상만 볼 수 있습니다.',
};

export async function fetchYouTubeStats(): Promise<YouTubeStats> {
  const token = (await requireSupabase().auth.getSession()).data.session?.access_token;
  if (!token) throw new Error('로그인이 필요합니다.');
  const res = await fetch('/api/youtube-stats', { headers: { Authorization: `Bearer ${token}` } });
  const body = (await res.json().catch(() => null)) as (YouTubeStats & { ok?: boolean; error?: string }) | null;
  if (!res.ok || body?.ok !== true) throw new Error(YOUTUBE_STATS_ERRORS[body?.error ?? ''] ?? `YouTube 통계 조회 실패 (HTTP ${res.status})`);
  return body;
}
