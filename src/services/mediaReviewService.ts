import { requireSupabase } from '../lib/supabase';
import { DataError, toDataError } from './errors';

/** 다른 AI 가 실제 이미지·영상·소리를 확인한 기록 */
export interface MediaReview {
  id: string;
  status: 'queued' | 'running' | 'done' | 'failed';
  verdict: 'pass' | 'fix' | 'human' | null;
  checks: { key: string; result: 'ok' | 'problem' | 'none'; at: number | null; note: string }[] | null;
  evidence: { scenes: { at: number; to: number | null; seen: string }[]; heard: string; tokens: Record<string, number> } | null;
  error: string | null;
  reviewer: string;
  files: number;
  at: string;
  /** 지금 내용(글·파일) 그대로를 검수한 것인지 */
  current: boolean;
  stalled: boolean;
}

export async function getMediaReview(postId: string): Promise<MediaReview | null> {
  const { data, error } = await requireSupabase().rpc('media_review_get', { p_post_id: postId });
  if (error) throw toDataError(error);
  return data as MediaReview | null;
}

const START_ERROR: Record<string, string> = {
  SWITCH_OFF: '설정의 "품질 검수"가 꺼져 있습니다.', NOT_PRODUCTION: '운영 사이트에서만 검수할 수 있습니다.', NOT_CONFIGURED: '서버에 Gemini 연결 설정이 없습니다.',
  NOT_CONFIRMED: '환자 사진·정보가 없음을 확인하고 확정한 뒤에 검수할 수 있습니다.', PERSONAL_DATA: '글에 전화번호 같은 개인정보가 있어 보내지 않았습니다.', IN_PROGRESS: '이미 검수하는 중입니다.',
  CHANGED: '그사이 내용이 바뀌었습니다. 새로고침해 주세요.', SAME_AI: '이 콘텐츠를 만든 AI 는 검수할 수 없습니다.', START_FAILED: '검수를 시작하지 못했습니다. 비용은 들지 않았습니다.',
};
/** 지금 내용을 이미 검수했으면 새로 시작하지 않고 false */
export async function startMediaReview(postId: string): Promise<boolean> {
  const token = (await requireSupabase().auth.getSession()).data.session?.access_token;
  if (!token) throw new DataError('forbidden', '로그인이 필요합니다.');
  const res = await fetch('/api/media-review', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ post_id: postId }) })
    .catch(() => { throw new DataError('network', '응답을 받지 못했습니다. 이미 시작됐을 수 있으니 잠시 뒤 상태를 확인해 주세요.'); });
  if (res.ok) return true;
  const code = ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? '';
  if (code === 'ALREADY_REVIEWED') return false;
  throw new DataError('invalid', START_ERROR[code] ?? `검수를 시작하지 못했습니다(${res.status}).`);
}
