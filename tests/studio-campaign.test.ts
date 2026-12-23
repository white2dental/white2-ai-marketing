import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { RATIO_PRESETS } from '../src/lib/studio/formats';
import { renderPage } from '../src/lib/studio/render';
import type { LayoutDoc, LayoutPage } from '../src/lib/studio/types';
import { campaignSteps, campaignView } from '../src/modules/studio/campaignLogic';

const sql = readFileSync(new URL('../supabase/migrations/20261223000300_studio_campaign.sql', import.meta.url), 'utf8');
const lim = JSON.parse(/select '(\{"eyebrow".*?\})'::jsonb/.exec(sql)![1]) as Record<string, number>;
const t = (n: number) => '가'.repeat(n);

describe('지시 1개 자동 제작', () => {
  // AI 는 완성 이미지를 보지 않으므로, 한도 안의 문구는 어떤 채널 규격에서도 잘리거나 겹치지 않아야 한다
  const base = { eyebrow: t(lim.eyebrow), headline: t(lim.headline), cta: t(lim.cta) };
  const short = t(lim.short_body), price = { price: t(lim.price), conditions: t(lim.conditions) };
  const pages: LayoutPage[] = [
    ...(['cover', 'closing'] as const).map((template): LayoutPage => ({ template, texts: { ...base, body: short, footnote: t(lim.footnote) } })),
    ...(['headline', 'offer'] as const).flatMap((template): LayoutPage[] => [
      { template, texts: { ...base, body: t(lim.body), footnote: t(lim.footnote) } },
      { template, texts: { ...base, body: short, ...price } },
    ]),
    { template: 'list', texts: { ...base, body: short }, items: Array.from({ length: lim.items }, () => t(lim.item)) },
  ];
  it.each(['4:5', '9:16'] as const)('한도까지 쓴 카드가 %s 에서 잘리지 않는다', (ratio) => {
    const doc: LayoutDoc = { schema: 'w2.layout.v1', format: RATIO_PRESETS[ratio], brand: { primary: '#0B3B60', accent: '#2BB3A3', name: '화이트이치과' }, pages };
    expect(pages.map((p, i) => [i, p.template, renderPage(doc, i).overflow])).toEqual(pages.map((p, i) => [i, p.template, []]));
  });

  it('상태 표시: 문제일 때만 답변을 받고, 직접 승인한 건은 승인됨', () => {
    expect(campaignView({ status: 'blocked', stage: 'review' })).toMatchObject({ label: '확인 필요', needsAnswer: true });
    expect(campaignView({ status: 'awaiting_owner', stage: 'approved' })).toMatchObject({ label: '승인됨', open: false });
    expect(campaignView({ status: 'ready', stage: 'approved' }).label).toContain('업로드 미연동');
    expect(campaignSteps({ tasks: { cards: { id: '1', status: 'review' } } })).toEqual(['카드 문구(GPT): 상대 AI 검수 중', '게시글(Claude): 시작 전', '최종 점검: 시작 전']);
  });
});
