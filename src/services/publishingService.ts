import { requireSupabase } from '../lib/supabase';
import { toQueueItem, type PublishPlanRow, type QueueItem } from '../lib/publishing/queue';
import { toDataError } from './errors';

/** SNS 발행 관리 — 조회 전용. 기존 studio_publish_plans 읽기 RLS(viewer 이상)만 사용, 쓰기·RPC 없음 */
export const PUBLISH_PLAN_SELECT =
  'id, content_id, channel, account_ref, branch, scheduled_at, status, created_at, '
  + 'content:contents(title), manifest:studio_release_manifests(revocation:studio_release_revocations(revoked_at))';

export async function listPublishQueue(limit = 200): Promise<QueueItem[]> {
  const { data, error } = await requireSupabase()
    .from('studio_publish_plans')
    .select(PUBLISH_PLAN_SELECT)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) throw toDataError(error);
  return ((data ?? []) as unknown as PublishPlanRow[]).map(toQueueItem);
}
