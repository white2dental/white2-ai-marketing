import { describe, expect, it } from 'vitest';
import { RATIO_PRESETS } from '../src/lib/studio/formats';
import { orderedPages, packageFileName, packageGate, packageNote, postText } from '../src/lib/studio/postPackage';
import { newDoc, renderPage, withDraftMark } from '../src/lib/studio/render';
import type { PublishPlan, StudioDetail } from '../src/lib/studio/types';

// 가상 샘플: 일반 치과 안내 카드뉴스(환자·진료 주장 없음)
function sample(over: { stage?: string; locked?: boolean; mock?: boolean; checkOk?: boolean; revoked?: boolean } = {}): StudioDetail {
  const doc = newDoc(RATIO_PRESETS['1:1'], 3, '화이트이치과');
  doc.pages[0].texts = { headline: '올바른 칫솔질 안내' };
  doc.pages[1].texts = { headline: '치실 사용 순서' };
  doc.pages[2].texts = { headline: '정기 검진 안내', cta: '진료 시간은 홈페이지 확인' };
  return {
    content: { id: 'c1', title: '구강 관리 안내', status: 'x', current_version_id: 'v2', content_type: 'card_news' },
    brief: { stage: over.stage ?? 'approved' } as StudioDetail['brief'],
    versions: [{
      id: 'v2', version_no: 2, body: doc, change_note: null, variant_label: null, lint: null,
      has_mock: over.mock ?? false, locked_at: over.locked === false ? null : '2026-12-16T00:00:00Z',
      created_at: '2026-12-16T00:00:00Z', created_by_actor: 'user', created_by_agent: null,
    }],
    assets: [], reviews: [], approvals: [], events: [], gate: null,
    manifests: [{ id: 'm1', version_id: 'v2', manifest_sha256: 'a'.repeat(64), created_at: '2026-12-16T00:00:00Z', page_count: 3, asset_count: 0, revoked_at: over.revoked ? '2026-12-16T01:00:00Z' : null, revoke_reason: null }],
    publish_check: { ok: over.checkOk ?? true, reasons: [] },
  };
}

const plan: PublishPlan = {
  id: 'p1', channel: 'instagram_feed', account_ref: '본점 인스타그램', language: 'ko',
  caption: '하루 세 번, 올바른 칫솔질로 구강 건강을 지키세요.', hashtags: ['#구강관리', '칫솔질'],
  link_url: 'https://example.com', cta: '자세한 안내는 링크에서', page_order: [2, 1, 3], scheduled_at: null,
  status: 'draft', warnings: [], snapshot_sha256: 'b'.repeat(64), created_at: '2026-12-16T00:00:00Z',
} as PublishPlan;

describe('게시용 패키지', () => {
  it('최종본은 승인·판정 통과·유효 매니페스트·잠금·모의 없음이 모두 있어야 한다', () => {
    expect(packageGate(sample())).toEqual({ final: true, reasons: [] });
    expect(packageGate(sample({ stage: 'withdrawn' })).final).toBe(false);
    expect(packageGate(sample({ checkOk: false })).reasons).toContain('발행 가능 판정 미통과');
    expect(packageGate(sample({ revoked: true })).reasons).toContain('유효한 승인 매니페스트 없음');
    expect(packageGate(sample({ locked: false })).reasons).toContain('현재 버전 미잠금');
    expect(packageGate(sample({ mock: true })).reasons).toContain('모의 자산 포함');
    expect(packageGate({ ...sample(), publish_check: null }).final).toBe(false);
  });

  it('발행 준비의 이미지 순서를 유지하고, 잘못된 순서는 기본 순서로', () => {
    expect(orderedPages([2, 1, 3], 3)).toEqual([1, 0, 2]);
    expect(orderedPages([], 3)).toEqual([0, 1, 2]);
    expect(orderedPages([1, 1, 2], 3)).toEqual([0, 1, 2]);
    expect(orderedPages([0, 1, 2], 3)).toEqual([0, 1, 2]);
  });

  it('게시 텍스트: 문구 → 행동 유도·링크 → 해시태그(# 보정)', () => {
    expect(postText(plan)).toBe('하루 세 번, 올바른 칫솔질로 구강 건강을 지키세요.\n\n자세한 안내는 링크에서\nhttps://example.com\n\n#구강관리 #칫솔질');
    expect(postText({ caption: '안내', cta: null, link_url: null, hashtags: [] })).toBe('안내');
  });

  it('파일명은 게시 순서 번호로 정렬되고 초안은 _draft', () => {
    expect(packageFileName('a', 0, 1, true)).toBe('a_01_p2.png');
    expect(packageFileName('a', 9, 0, false)).toBe('a_10_p1_draft.png');
  });

  it('샘플 실증: 승인본은 순서대로 렌더링되고 안내문에 순서·채널·매니페스트가 남는다', () => {
    const d = sample();
    const gate = packageGate(d);
    const order = orderedPages(plan.page_order, 3);
    const svgs = order.map((i) => renderPage(d.versions[0].body, i).svg);
    expect(svgs[0]).toContain('치실 사용 순서');
    expect(svgs[1]).toContain('올바른 칫솔질 안내');
    expect(svgs.join('')).not.toContain('검수용 초안');
    const files = order.map((pi, pos) => packageFileName('x', pos, pi, gate.final));
    const note = packageNote(d, plan, gate, files);
    expect(note.startsWith('[최종본]')).toBe(true);
    expect(note).toContain('1. x_01_p2.png\n2. x_02_p1.png\n3. x_03_p3.png');
    expect(note).toContain('인스타그램 피드');
    expect(note).toContain('a'.repeat(64));
    expect(note).toContain('#구강관리 #칫솔질');
  });

  it('승인 전·철회 상태는 내부 초안으로 표시되고 이미지에 초안 표시가 들어간다', () => {
    const d = sample({ revoked: true, stage: 'withdrawn' });
    const gate = packageGate(d);
    const note = packageNote(d, plan, gate, ['x_01_p2_draft.png']);
    expect(note.startsWith('[내부 초안 — 외부 게시 금지]')).toBe(true);
    expect(note).not.toContain('[최종본]');
    const svg = withDraftMark(renderPage(d.versions[0].body, 0).svg, 1080, 1080);
    expect(svg).toContain('검수용 초안');
  });
});
