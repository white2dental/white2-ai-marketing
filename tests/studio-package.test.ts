import { expect, it } from 'vitest';
import * as pkg from '../src/lib/studio/postPackage';
import type { PublishPlan, StudioDetail } from '../src/lib/studio/types';

const d = { content: { current_version_id: 'v' }, brief: { stage: 'approved' }, publish_check: { ok: true }, manifests: [{ id: 'm', version_id: 'v', manifest_sha256: 'h', page_count: 3 }],
  versions: [{ id: 'v', body: { pages: [1, 2, 3] }, locked_at: 't' }] } as unknown as StudioDetail;
const plan = { account_ref: '본점', page_order: [2, 1, 3], status: 'draft' } as unknown as PublishPlan;
const link = (o = {}) => ({ manifest_id: 'm', snapshot: { schema: 'w2.publish_plan.v1', manifest_id: 'm', version_id: 'v', manifest_sha256: 'h', ...plan, ...o } });
const gate = (l: pkg.PlanLink | null) => pkg.packageGate(d, plan, l).reasons;

it('스냅샷 값만 최종본, 이전 스냅샷·순서 오류 차단', () => {
  expect([gate(link()), gate({ ...link(), manifest_id: 'x' }), gate(null), gate(link({ page_order: [1, 1, 2] }))])
    .toEqual([[], ['현 승인본이 아닌 발행 준비'], ['발행 준비 연결 확인 불가'], ['게시 순서 오류']]);
  expect(pkg.postData({ ...plan, account_ref: '다른' }, link()).account_ref).toBe('본점');
});

it('승인 SHA-256 과 다른 바이트·신고 지문은 렌더 전 차단', async () => {
  const fp = (s = 'server_verified') => [{ asset_id: 'a', storage_path: 'p', sha256: '0'.repeat(64), sha256_source: s, mime_type: 'image/png' }];
  const err = (f: unknown) => pkg.verifiedAssets({ pages: [{ background: { asset_id: 'a' } }], brand: {} } as never, f as never, async () => new Blob(['x'])).catch((e) => e.message);
  expect(await Promise.all([err(fp()), err(fp('client_declared'))])).toEqual(['원본이 승인본과 다름(SHA-256 불일치)', '승인 지문 없음']);
});
