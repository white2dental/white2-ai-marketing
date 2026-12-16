import { expect, it } from 'vitest';
import { RATIO_PRESETS } from '../src/lib/studio/formats';
import * as pkg from '../src/lib/studio/postPackage';
import { newDoc } from '../src/lib/studio/render';
import type { PublishPlan, StudioDetail } from '../src/lib/studio/types';

// 전체 흐름: e2e/studio-package
const d = { content: { current_version_id: 'v2' }, brief: { stage: 'approved' }, publish_check: { ok: true }, manifests: [{ id: 'm2', version_id: 'v2', manifest_sha256: 'm2', page_count: 3 }],
  versions: [{ id: 'v2', body: newDoc(RATIO_PRESETS['1:1'], 3, 'W'), locked_at: 't' }] } as unknown as StudioDetail;
const plan = { account_ref: '본점', caption: '칫솔질', page_order: [2, 1, 3], scheduled_at: '2030', status: 'draft' } as unknown as PublishPlan;
const link = (o = {}) => ({ manifest_id: 'm2', snapshot: { schema: 'w2.publish_plan.v1', manifest_id: 'm2', version_id: 'v2', manifest_sha256: 'm2', ...plan, ...o } });
const gate = (l: pkg.PlanLink | null) => pkg.packageGate(d, plan, l, true).reasons;

it('스냅샷 값만 최종본, 잘못된 순서 차단', () => {
  expect(gate(link())).toEqual([]);
  expect(gate({ ...link(), manifest_id: 'm1' })).toEqual(['현 승인본이 아닌 발행 준비']);
  expect(gate(null)).toEqual(['발행 준비 연결 확인 불가']);
  expect(gate(link({ page_order: [1, 1, 2] }))).toEqual(['게시 순서 오류']);
  const p = pkg.postData({ ...plan, account_ref: '다른', scheduled_at: '2031', page_order: [1, 2, 3] }, link());
  expect([p.account_ref, p.scheduled_at, p.page_order]).toEqual(['본점', '2030', [2, 1, 3]]);
  for (const bad of [[], [0, 1, 2], [1, 2], [1.5, 2, 3], null]) expect(pkg.orderedPages(bad, 3)).toBeNull();
});
