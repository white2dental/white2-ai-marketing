import { describe, expect, it } from 'vitest';
import { RATIO_PRESETS } from '../src/lib/studio/formats';
import * as pkg from '../src/lib/studio/postPackage';
import { newDoc, renderPage } from '../src/lib/studio/render';
import type { PublishPlan, StudioDetail } from '../src/lib/studio/types';

// 가상 일반 안내 샘플(환자·진료 주장 없음)
function sample(o: { stage?: string; locked?: boolean; mock?: boolean; checkOk?: boolean; revoked?: boolean } = {}): StudioDetail {
  const doc = newDoc(RATIO_PRESETS['1:1'], 3, '화이트이치과');
  ['올바른 칫솔질 안내', '치실 사용 순서', '정기 검진 안내'].forEach((h, i) => (doc.pages[i].texts = { headline: h }));
  doc.pages[1].background = { asset_id: 'a1' };
  const m = (id: string, v: string, h: string, revoked: boolean) =>
    ({ id, version_id: v, manifest_sha256: h.repeat(64), created_at: 't', page_count: 3, asset_count: 1, revoked_at: revoked ? 't' : null, revoke_reason: null });
  return {
    content: { id: 'c1', title: '구강 관리 안내', status: 'x', current_version_id: 'v2', content_type: 'card_news' },
    brief: { stage: o.stage ?? 'approved' } as StudioDetail['brief'],
    versions: [{ id: 'v2', version_no: 2, body: doc, change_note: null, variant_label: null, lint: null, has_mock: o.mock ?? false,
      locked_at: o.locked === false ? null : 't', created_at: 't', created_by_actor: 'user', created_by_agent: null }],
    assets: [], reviews: [], approvals: [], events: [], gate: null,
    manifests: [m('m1', 'v1', 'c', true), m('m2', 'v2', 'a', !!o.revoked)],
    publish_check: { ok: o.checkOk ?? true, reasons: [] },
  };
}
const plan = { id: 'p1', channel: 'instagram_feed', account_ref: '본점', caption: '칫솔질 안내', hashtags: ['#구강관리', '칫솔질'],
  link_url: 'https://example.com', cta: '자세히', page_order: [2, 1, 3], status: 'draft', snapshot_sha256: 'b'.repeat(64) } as PublishPlan;
const snap = (o: Record<string, unknown> = {}) => ({ schema: 'w2.publish_plan.v1', manifest_id: 'm2', version_id: 'v2', manifest_sha256: 'a'.repeat(64),
  channel: plan.channel, caption: plan.caption, cta: plan.cta, link_url: plan.link_url, hashtags: plan.hashtags, page_order: plan.page_order, ...o });
const link: pkg.PlanLink = { manifest_id: 'm2', snapshot: snap() };
const gate = (d: StudioDetail, l: pkg.PlanLink | null = link, p = plan, loaded = true) => pkg.packageGate(d, p, l, loaded).reasons;

describe('게시용 패키지 최종본 판정(실패 시 닫힘)', () => {
  it('모든 조건 충족 시에만 최종본', () => {
    expect(gate(sample())).toEqual([]);
    for (const o of [{ stage: 'withdrawn' }, { checkOk: false }, { revoked: true }, { locked: false }, { mock: true }]) expect(gate(sample(o))).toHaveLength(1);
  });
  it('이전 승인본 스냅샷·연결 확인 불가·스냅샷 불일치·취소는 차단', () => {
    expect(gate(sample(), { manifest_id: 'm1', snapshot: snap({ manifest_id: 'm1', version_id: 'v1', manifest_sha256: 'c'.repeat(64) }) })).toEqual(['현 승인본이 아닌 발행 준비']);
    expect(gate(sample(), null)).toEqual(['발행 준비 연결 확인 불가']);
    expect(gate(sample(), { manifest_id: 'm2', snapshot: snap({ caption: '이전 문구' }) })).toEqual(['발행 준비 스냅샷 불일치']);
    expect(gate(sample(), link, { ...plan, status: 'cancelled' })).toEqual(['취소된 발행 준비']);
  });
  it('잘못된 순서는 기본 순서로 바꾸지 않고 차단', () => {
    for (const bad of [[], [1, 1, 2], [0, 1, 2], [1, 2], [1, 2, 3, 4], [1.5, 2, 3]]) expect(pkg.orderedPages(bad, 3)).toBeNull();
    expect(gate(sample(), { manifest_id: 'm2', snapshot: snap({ page_order: [1, 2] }) }, { ...plan, page_order: [1, 2] })).toEqual(['게시 순서 오류']);
  });
  it('원본 로드 실패는 차단, 렌더 자리표시 감지', () => {
    expect(gate(sample(), link, plan, false)).toEqual(['원본 이미지 로드 미확인']);
    const doc = sample().versions[0].body;
    expect(pkg.hasPlaceholder(renderPage(doc, 1).svg)).toBe(true);
    expect(pkg.hasPlaceholder(renderPage(doc, 1, { url: () => 'blob:x', isMock: () => false }).svg)).toBe(false);
  });
});

describe('게시용 패키지 내용', () => {
  it('게시 텍스트·순서·안내문', () => {
    expect(pkg.postText(plan)).toBe('칫솔질 안내\n\n자세히\nhttps://example.com\n\n#구강관리 #칫솔질');
    const d = sample();
    const order = pkg.orderedPages(plan.page_order, 3)!;
    expect(renderPage(d.versions[0].body, order[0]).svg).toContain('치실 사용 순서');
    const files = order.map((pi, k) => pkg.packageFileName('x', k, pi, true));
    const note = pkg.packageNote(d, plan, pkg.packageGate(d, plan, link, true), files);
    expect(note).toMatch(/^\[최종본\][^]*1\. x_01_p2\.png\n2\. x_02_p1\.png\n3\. x_03_p3\.png/);
    expect(pkg.packageNote(d, plan, pkg.packageGate(d, plan, null, true), files)).toMatch(/^\[내부 초안 — 외부 게시 금지\]/);
  });
  it('ZIP: 파일 순서 유지·CRC·끝 레코드', () => {
    expect(pkg.crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
    const names = ['x_01_p2.png', 'x_02_p1.png', '게시.txt'];
    const z = pkg.zipStore(names.map((name, i) => ({ name, data: new Uint8Array([i, i + 1]) })));
    const v = new DataView(z.buffer);
    expect([v.getUint32(z.length - 22, true), v.getUint16(z.length - 12, true)]).toEqual([0x06054b50, 3]);
    const found: string[] = [];
    for (let p = 0; v.getUint32(p, true) === 0x04034b50; p += 30 + v.getUint16(p + 26, true) + v.getUint32(p + 18, true)) {
      found.push(new TextDecoder().decode(z.subarray(p + 30, p + 30 + v.getUint16(p + 26, true))));
    }
    expect(found).toEqual(names);
  });
});
