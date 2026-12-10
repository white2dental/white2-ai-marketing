import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { LIVE_PROVIDERS, providerById } from '../netlify/lib/studio/imageProviders';
import { RATIO_PRESETS, ratioOk } from '../src/lib/studio/formats';
import {
  assertExternalTransferAllowed,
  buildBackgroundPrompt,
  ImageProviderError,
  mockImageProvider,
  type AssetRef,
} from '../src/lib/studio/imageAdapter';
import { lintDoc, STUDIO_BLOCKED_PHRASES, textOf } from '../src/lib/studio/lint';
import { escapeXml, fitText, newDoc, renderPage, withDraftMark, wrap } from '../src/lib/studio/render';
import type { LayoutDoc, StudioAsset, StudioBrief } from '../src/lib/studio/types';
import { diffDocs } from '../src/modules/studio/studioLogic';

const MIGRATION = readFileSync('supabase/migrations/20261211000100_content_studio.sql', 'utf8');

const brief: Pick<StudioBrief, 'formats' | 'deliverable' | 'page_count' | 'required_copy' | 'price_terms' | 'prohibitions'> = {
  formats: [RATIO_PRESETS['1:1']],
  deliverable: 'ad_image',
  page_count: 1,
  required_copy: ['화이트이치과'],
  price_terms: ['스케일링 19,000원', '1인 1회, 12월 31일까지'],
  prohibitions: ['파격'],
};

function doc(texts: Record<string, string>, extra: Partial<LayoutDoc['pages'][number]> = {}): LayoutDoc {
  const d = newDoc(RATIO_PRESETS['1:1'], 1, '화이트이치과');
  d.pages[0] = { ...d.pages[0], texts, ...extra };
  return d;
}
const asset = (over: Partial<StudioAsset>): StudioAsset => ({
  id: 'a1', asset_role: 'facility_photo', storage_path: 'x', mime_type: 'image/png', file_size: 1, width: 1, height: 1, locked: false,
  sensitivity: 'none', consent_ref: false, is_mock: false, original_name: null, generation_meta: {}, created_at: '', ...over,
});

describe('금지 표현 목록: 화면 검사 = 서버 검사(마이그레이션)', () => {
  it('private.studio_blocked_phrases() 와 STUDIO_BLOCKED_PHRASES 가 같다', () => {
    const m = /studio_blocked_phrases\(\)[\s\S]*?select array\[([\s\S]*?)\]::text\[\]/.exec(MIGRATION);
    expect(m).not.toBeNull();
    const sqlList = [...m![1].matchAll(/'([^']*)'/g)].map((x) => x[1]);
    expect(sqlList).toEqual([...STUDIO_BLOCKED_PHRASES]);
  });
});

describe('즉시 검사 (서버 private.studio_lint 와 같은 규칙)', () => {
  const good = { headline: '연말 잇몸 관리', price: '스케일링 19,000원', conditions: '1인 1회, 12월 31일까지', cta: '화이트이치과 예약 문의' };
  it('필수 문구·가격·조건 원문 일치면 통과', () => {
    expect(lintDoc(doc(good), brief, []).ok).toBe(true);
  });
  it('가격 원문이 한 글자라도 다르면 차단 (쉼표·공백 포함)', () => {
    const r = lintDoc(doc({ ...good, price: '스케일링 19000원' }), brief, []);
    expect(r.ok).toBe(false);
    expect(r.issues.map((i) => i.code)).toContain('PRICE_TERM_MISMATCH');
    expect(lintDoc(doc({ ...good, conditions: '1인 1회,12월 31일까지' }), brief, []).ok).toBe(false);
  });
  it('공통 금지 표현·의뢰서 금지어 차단, 영문 대소문자 무시', () => {
    const r = lintDoc(doc({ ...good, body: '통증 없는 완치, 파격 할인' }), brief, []);
    const blocked = r.issues.filter((i) => i.code === 'BLOCKED_PHRASE').map((i) => i.detail);
    expect(blocked).toEqual(expect.arrayContaining(['완치', '통증 없', '파격']));
  });
  it('규격·페이지 수 불일치 차단', () => {
    const d = doc(good);
    d.format = { ratio: '4:3', width: 1200, height: 900 };
    expect(lintDoc(d, brief, []).issues.map((i) => i.code)).toContain('FORMAT_MISMATCH');
    const two = { ...doc(good), pages: [doc(good).pages[0], doc(good).pages[0]] };
    expect(lintDoc(two, brief, []).issues.map((i) => i.code)).toContain('PAGE_COUNT');
  });
  it('모의 자산·동의 없는 민감 자산·없는 자산 차단', () => {
    const d = doc(good, { background: { asset_id: 'm1' }, photo: { asset_id: 'c1' } });
    const r = lintDoc(d, brief, [asset({ id: 'm1', is_mock: true, asset_role: 'ai_background' }), asset({ id: 'c1', asset_role: 'clinical_photo', sensitivity: 'clinical' })]);
    expect(r.has_mock).toBe(true);
    expect(r.issues.map((i) => i.code)).toEqual(expect.arrayContaining(['MOCK_ASSET', 'SENSITIVE_NO_CONSENT']));
    expect(lintDoc(doc(good, { photo: { asset_id: 'zz' } }), brief, []).issues.map((i) => i.code)).toContain('UNKNOWN_ASSET');
  });
  it('textOf 는 texts 값만 줄바꿈으로 연결(서버 studio_text_of 와 같음)', () => {
    expect(textOf(doc({ headline: 'A', body: 'B' }))).toBe('A\nB');
  });
});

describe('규격 (DB studio_ratio_ok 와 같은 규칙)', () => {
  it('프리셋은 모두 유효, 비율·범위 위반은 거부', () => {
    for (const f of Object.values(RATIO_PRESETS)) expect(ratioOk(f)).toBe(true);
    expect(ratioOk({ ratio: '10:7', width: 1000, height: 701 })).toBe(false);
    expect(ratioOk({ ratio: '9:16', width: 1080, height: 1920 })).toBe(true);
    expect(ratioOk({ ratio: 'custom', width: 200, height: 900 })).toBe(false);
    expect(ratioOk({ ratio: 'custom', width: 4096, height: 320 })).toBe(true);
  });
  it('마이그레이션 비율 규칙에 5개 비율 + custom 이 모두 있다', () => {
    for (const r of ["'1:1'", "'2:1'", "'9:16'", "'10:7'", "'4:3'", "'custom'"]) expect(MIGRATION).toContain(`when ${r}`);
  });
});

describe('렌더러: 한글 텍스트 합성·안전', () => {
  it('사용자 문자열은 escape 되어 SVG 를 깨거나 스크립트를 넣을 수 없다', () => {
    const svg = renderPage(doc({ headline: '<script>alert(1)</script>"&\'', body: '</svg><img src=x onerror=alert(1)>' }), 0).svg;
    expect(svg).not.toContain('<script');
    expect(svg).not.toContain('<img');
    expect(svg).toContain('&lt;script&gt;');
    expect(escapeXml(`<>&"'`)).toBe('&lt;&gt;&amp;&quot;&#39;');
  });
  it('외부 URL·javascript: 이미지 주소는 쓰지 않고 자리표시로 대체, blob:/data:image 만 허용', () => {
    const d = doc({ headline: 'h' }, { background: { asset_id: 'a' } });
    const bad = renderPage(d, 0, { url: () => 'https://evil.example/x.png', isMock: () => false }).svg;
    expect(bad).not.toContain('evil.example');
    const js = renderPage(d, 0, { url: () => 'javascript:alert(1)', isMock: () => false }).svg;
    expect(js).not.toContain('javascript:');
    const ok = renderPage(d, 0, { url: () => 'blob:http://localhost/123', isMock: () => false }).svg;
    expect(ok).toContain('href="blob:http://localhost/123"');
  });
  it('모의 자산은 "MOCK · 실제 산출물 아님" 표시로만 그린다', () => {
    const svg = renderPage(doc({ headline: 'h' }, { background: { asset_id: 'm' } }), 0, { url: () => null, isMock: () => true }).svg;
    expect(svg).toContain('MOCK · 실제 산출물 아님');
  });
  it('잠금 사진 칸은 원본 비율 유지(meet), 배경은 채움(slice)', () => {
    const svg = renderPage(doc({ headline: 'h' }, { photo: { asset_id: 'p' }, background: { asset_id: 'b' } }), 0, { url: () => 'blob:x', isMock: () => false }).svg;
    expect(svg).toMatch(/preserveAspectRatio="xMidYMid meet"/);
    expect(svg).toMatch(/preserveAspectRatio="xMidYMid slice"/);
  });
  it('가격·조건 원문이 그대로 출력된다', () => {
    const svg = renderPage(doc({ headline: '연말 잇몸 관리', price: '스케일링 19,000원', conditions: '1인 1회, 12월 31일까지' }), 0).svg;
    expect(svg).toContain('스케일링 19,000원');
    expect(svg).toContain('1인 1회, 12월 31일까지');
  });
  it('줄바꿈은 단어 단위, 긴 단어는 글자 단위, 넘치면 overflow 보고', () => {
    expect(wrap('정기 검진으로 잇몸 건강을 지키세요', 6.2)).toEqual(['정기 검진으로', '잇몸 건강을', '지키세요']);
    expect(wrap('가나다라마바사아자차', 3).every((l) => [...l].length <= 3)).toBe(true);
    const f = fitText('짧은 제목', 600, 100, 40, 2);
    expect(f.size).toBe(100);
    const r = renderPage(doc({ headline: '아주 '.repeat(60) }), 0);
    expect(r.overflow).toContain('headline');
  });
  it('승인 전 내보내기에는 "검수용 초안" 표시를 덧씌운다', () => {
    const svg = withDraftMark(renderPage(doc({ headline: 'h' }), 0).svg, 1080, 1080);
    expect(svg).toContain('검수용 초안 · 승인 전 외부 사용 금지');
    expect(svg.endsWith('</svg>')).toBe(true);
  });
  it('모든 비율·템플릿 조합이 해당 크기의 SVG 를 만든다', () => {
    for (const f of Object.values(RATIO_PRESETS)) {
      for (const t of ['cover', 'headline', 'offer', 'list', 'closing'] as const) {
        const d = newDoc(f, 1, '화이트이치과');
        d.pages[0] = { template: t, texts: { eyebrow: '연말 이벤트', headline: '올해 잇몸 관리, 아직이라면', body: '정기 검진으로 잇몸 건강을 지키세요', price: '스케일링 19,000원', cta: '예약 문의' }, items: ['검진', '스케일링'] };
        const svg = renderPage(d, 0).svg;
        expect(svg).toContain(`viewBox="0 0 ${f.width} ${f.height}"`);
      }
    }
  });
});

describe('이미지 공급사 adapter', () => {
  const ref = (o: Partial<AssetRef>): AssetRef => ({ id: 'x', role: 'reference', sensitivity: 'none', locked: false, isMock: false, ...o });
  it('민감·원본·잠금·모의 자산은 외부 전송 차단', () => {
    expect(() => assertExternalTransferAllowed([ref({ sensitivity: 'clinical' })])).toThrow(ImageProviderError);
    expect(() => assertExternalTransferAllowed([ref({ sensitivity: 'patient_identifiable' })])).toThrow(/민감/);
    for (const role of ['logo', 'doctor_photo', 'clinical_photo', 'final_artwork'] as const) {
      expect(() => assertExternalTransferAllowed([ref({ role })])).toThrow(/원본/);
    }
    expect(() => assertExternalTransferAllowed([ref({ locked: true })])).toThrow();
    expect(() => assertExternalTransferAllowed([ref({ isMock: true })])).toThrow();
    expect(() => assertExternalTransferAllowed([ref({})])).not.toThrow();
  });
  it('배경 프롬프트에는 글자·얼굴·임상 묘사 금지 조건이 항상 붙는다', () => {
    const p = buildBackgroundPrompt('밝은 진료실');
    expect(p).toMatch(/no text/);
    expect(p).toMatch(/no human faces/);
    expect(p).toMatch(/no close-up of teeth/);
    expect(() => buildBackgroundPrompt('  ')).toThrow();
  });
  it('모의 공급사는 파일 없이 isMock 결과만 낸다', async () => {
    const r = await mockImageProvider.generate({ purpose: 'background', prompt: '진료실', ratio: '1:1', width: 1080, height: 1080 });
    expect(r).toMatchObject({ provider: 'mock', isMock: true, storagePath: null });
  });
  it('실제 공급사는 모두 비용 가드 미구현으로 차단되며 네트워크를 쓰지 않는다', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    expect(LIVE_PROVIDERS.length).toBeGreaterThan(0);
    for (const p of LIVE_PROVIDERS) {
      await expect(p.generate({ purpose: 'background', prompt: 'x', ratio: '1:1', width: 1024, height: 1024 })).rejects.toMatchObject({
        code: 'IMAGE_COST_GUARD_NOT_IMPLEMENTED',
      });
      expect(p.estimate({ purpose: 'background', prompt: 'x', ratio: '1:1', width: 1024, height: 1024 }).verified).toBe(false);
    }
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    expect(providerById('mock')).toBe(mockImageProvider);
    expect(providerById('unknown')).toBeNull();
  });
  it('서버 adapter 는 키 환경변수를 읽지 않는다(Phase 3-A)', () => {
    const src = readFileSync('netlify/lib/studio/imageProviders.ts', 'utf8');
    expect(src).not.toMatch(/process\.env/);
  });
});

describe('버전 비교', () => {
  it('텍스트·템플릿·사진 변경을 페이지별로 보여준다', () => {
    const a = doc({ headline: 'A', price: '스케일링 19,000원' });
    const b = doc({ headline: 'B', price: '스케일링 19,000원' }, { template: 'cover', photo: { asset_id: 'p' } });
    const d = diffDocs(a, b);
    expect(d.map((x) => x.field)).toEqual(expect.arrayContaining(['제목', '템플릿', '사진']));
    expect(d.find((x) => x.field === '가격')).toBeUndefined();
  });
});
