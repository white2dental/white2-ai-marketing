import { expect, it } from 'vitest';
import { derive } from '../src/lib/studio/postPackage';

it('현 승인본 스냅샷만 최종본 후보: 이전 스냅샷·연결 없음·순서 오류 차단', () => {
  const m = { id: 'm', version_id: 'v', manifest_sha256: 'h', page_count: 2 }, A = '현 승인본이 아닌 발행 준비', B = '발행 준비 연결 확인 불가';
  const d = { content: { current_version_id: 'v', title: 't' }, brief: { stage: 'approved' }, publish_check: { ok: true }, publish_plans: [{ id: 'p', status: 'draft' }],
    manifests: [m], versions: [{ id: 'v', body: { pages: [1, 2] }, locked_at: 't' }] } as never;
  const r = (o: object | null, id = 'm', v?: string) => derive(d, o && { p: { manifest_id: id, snapshot: { schema: 'w2.publish_plan.v1', ...m, id: 0, manifest_id: 'm', page_order: [2, 1], ...o } } }, v).reasons;
  expect([r({}), r({}, 'x'), r({ version_id: 'u' }), r(null), r({ page_order: [1, 1] })]).toEqual([[], [A], [A], ['게시 순서 오류', B], ['게시 순서 오류']]);
  expect([r({}, 'm', 'v'), r({}, 'm', 'u')]).toEqual([[], ['화면과 다른 현 버전(새로고침 필요)']]); // 다른 세션의 버전 변경
});
