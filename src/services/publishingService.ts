import { requireSupabase } from '../lib/supabase';
import { joinQueue, RECENT_LIMIT, type Item, type PlanRow } from '../lib/publishing/queue';
import { toDataError } from './errors';

/** 조회 전용(기존 viewer 이상 읽기 RLS, 쓰기·RPC 없음). 관계 임베드 없이 평면 SELECT 만.
 *  역할별 로컬 검증: supabase/tests/publishing_read_test.sql */
export const QUERIES = [
  ['studio_publish_plans', 'id, content_id, manifest_id, channel, account_ref, scheduled_at, status, created_at'],
  ['contents', 'id, title'],
  ['studio_release_manifests', 'id'],
  ['studio_release_revocations', 'manifest_id'],
] as const;

type Db = Pick<ReturnType<typeof requireSupabase>, 'from'>;
async function rows<T>(q: PromiseLike<{ data: unknown; error: unknown }>): Promise<T[]> {
  const { data, error } = await q;
  if (error) throw toDataError(error);
  return (data ?? []) as T[];
}

/** 최근 200건(작성 시각·id 내림차순 — 동일 시각도 결정적) + 1건 더 조회해 더 오래된 항목 존재 여부 */
export async function listPublishQueue(db: Db = requireSupabase()): Promise<{ items: Item[]; older: boolean }> {
  const [[pt, pc], ...rest] = QUERIES;
  const all = await rows<PlanRow>(db.from(pt).select(pc)
    .order('created_at', { ascending: false }).order('id', { ascending: false }).limit(RECENT_LIMIT + 1));
  const plans = all.slice(0, RECENT_LIMIT);
  const ids = (k: 'content_id' | 'manifest_id') => [...new Set(plans.map((p) => p[k]))];
  const keys = [['id', ids('content_id')], ['id', ids('manifest_id')], ['manifest_id', ids('manifest_id')]] as const;
  const [c, m, r] = await Promise.all(rest.map(([t, cols], i) =>
    (plans.length ? rows<never>(db.from(t).select(cols).in(keys[i][0], keys[i][1])) : Promise.resolve([]))));
  return { items: joinQueue(plans, c, m, r), older: all.length > RECENT_LIMIT };
}
