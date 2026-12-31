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
      for (const t of ['cover', 'headline', 'offer', 'list', 'closing', 'postcard'] as const) {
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

// ---------------------------------------------------------------------------
// GPT 1차 검수 반영: 채널 범위·검수 점수 정책·서버 자산 검증
// ---------------------------------------------------------------------------
import { CHANNEL_LABELS, CHANNEL_RATIOS, PUBLISH_CHANNELS } from '../src/lib/studio/formats';
import { DEFAULT_REVIEW_POLICY, reviewShortfalls, reviewTotal } from '../src/lib/studio/lint';
import { REVIEW_CRITERIA } from '../src/lib/studio/types';
import { MAX_ASSET_BYTES, sniffImageMime, verifyAsset } from '../netlify/lib/studio/assetVerify';

describe('channel scope (관리자 확정 2026-12-10)', () => {
  it('Naver·Kakao·TikTok·홈페이지 채널이 화면·DB 어디에도 없다', () => {
    const banned = /naver|kakao|tiktok|web_banner|homepage/i;
    expect(Object.keys(CHANNEL_LABELS).filter((c) => banned.test(c))).toEqual([]);
    const briefCheck = /channel\s+text not null check \(channel in \(([\s\S]*?)\)\)/.exec(MIGRATION)?.[1] ?? '';
    expect(briefCheck).not.toMatch(banned);
    const dbChannels = [...briefCheck.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort();
    expect(dbChannels).toEqual(Object.keys(CHANNEL_LABELS).sort());
  });
  it('채널별 권장 비율이 DB private.studio_channel_ratios 와 같다', () => {
    const body = /function private\.studio_channel_ratios[\s\S]*?\$\$;/.exec(MIGRATION)?.[0] ?? '';
    for (const c of PUBLISH_CHANNELS) {
      const m = new RegExp(`when '${c}' then array\\[([^\\]]*)\\]`).exec(body);
      expect(m, c).not.toBeNull();
      expect([...m![1].matchAll(/'([^']+)'/g)].map((x) => x[1])).toEqual(CHANNEL_RATIOS[c]);
    }
  });
  it('4:5·1.91:1 비율 규칙이 DB 와 같다', () => {
    expect(ratioOk({ ratio: '4:5', width: 1080, height: 1350 })).toBe(true);
    expect(ratioOk({ ratio: '4:5', width: 1080, height: 1080 })).toBe(false);
    expect(ratioOk({ ratio: '1.91:1', width: 1200, height: 628 })).toBe(true);
    expect(ratioOk({ ratio: '1.91:1', width: 1200, height: 700 })).toBe(false);
    expect(MIGRATION).toContain("when '4:5'  then p_w * 5 = p_h * 4");
    expect(MIGRATION).toContain("when '1.91:1' then p_w * 100 between p_h * 190 and p_h * 192");
  });
});

describe('review policy (서버 판정과 같은 계산)', () => {
  const good = Object.fromEntries(REVIEW_CRITERIA.map((k) => [k, 92])) as Record<string, number>;
  it('총점은 9개 항목 평균(소수 1자리)', () => {
    expect(reviewTotal({ ...good, final_visual: 88 }, REVIEW_CRITERIA)).toBe(91.6);
    expect(reviewTotal({ korean_text: 90 }, REVIEW_CRITERIA)).toBeNull();
  });
  it('핵심 항목 0점·최소 미달·치명 결함·평균 미달은 합격 불가', () => {
    expect(reviewShortfalls(good, REVIEW_CRITERIA, 0)).toEqual([]);
    expect(reviewShortfalls({ ...good, medical_ad_compliance: 0 }, REVIEW_CRITERIA, 0)).toContain('CRITICAL_BELOW_MIN:medical_ad_compliance');
    expect(reviewShortfalls({ ...good, price_terms_match: 89 }, REVIEW_CRITERIA, 0)).toContain('CRITICAL_BELOW_MIN:price_terms_match');
    expect(reviewShortfalls({ ...good, channel_fit: 59 }, REVIEW_CRITERIA, 0)).toContain('CRITERION_BELOW_MIN:channel_fit');
    expect(reviewShortfalls(good, REVIEW_CRITERIA, 1)).toContain('FATAL_ISSUE');
    const low = Object.fromEntries(REVIEW_CRITERIA.map((k) => [k, 90])) as Record<string, number>;
    low.anatomy_photo = 60;
    low.channel_fit = 60;
    expect(reviewShortfalls(low, REVIEW_CRITERIA, 0).some((r) => r.startsWith('TOTAL_BELOW_PASS'))).toBe(true);
  });
  it('기본값·핵심 항목이 DB 정책과 같다', () => {
    const body = /function private\.studio_review_policy[\s\S]*?\$\$;/.exec(MIGRATION)?.[0] ?? '';
    expect(body).toContain(`'pass_score')::numeric, ${DEFAULT_REVIEW_POLICY.pass_score})`);
    expect(body).toContain(`'critical_min')::numeric, ${DEFAULT_REVIEW_POLICY.critical_min})`);
    expect(body).toContain(`'criterion_min')::numeric, ${DEFAULT_REVIEW_POLICY.criterion_min})`);
    expect(body).toContain(`array[${DEFAULT_REVIEW_POLICY.critical_keys.map((k) => `'${k}'`).join(', ')}]`);
  });
});

describe('server asset verification (서비스 키 서버 전용, 실패 시 닫힘)', () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const target = {
    asset_id: '11111111-1111-4111-8111-111111111111',
    storage_path: '22222222-2222-4222-8222-222222222222/33333333-3333-4333-8333-333333333333.png',
    storage_object_id: '44444444-4444-4444-8444-444444444444',
    storage_etag: '"e1"',
    file_size: PNG.length,
    mime_type: 'image/png',
  };
  const user = '00000000-0000-4000-8000-000000000004';
  function deps(res: Response) {
    const calls: { fn: string; args: Record<string, unknown> }[] = [];
    const rpc = {
      async call<T>(fn: string, args: Record<string, unknown>): Promise<T> {
        calls.push({ fn, args });
        if (fn === 'svc_studio_asset_target') return target as T;
        return { asset_id: target.asset_id, sha256_source: 'server_verified' } as T;
      },
    };
    const fetchFn = vi.fn(async () => res) as unknown as typeof fetch;
    return { d: { rpc, fetchFn, supabaseUrl: 'https://example.supabase.co', serviceKey: 'eyJservice' }, calls, fetchFn };
  }

  it('매직 바이트로 실제 형식 판별', () => {
    expect(sniffImageMime(PNG)).toBe('image/png');
    expect(sniffImageMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(sniffImageMime(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]))).toBe('image/webp');
    expect(sniffImageMime(new TextEncoder().encode('<svg xmlns='))).toBeNull();
  });
  it('실제 바이트 SHA-256 과 감지 형식을 기록 함수에 넘긴다', async () => {
    const { d, calls, fetchFn } = deps(new Response(PNG, { status: 200, headers: { etag: '"e1"' } }));
    const r = await verifyAsset(d, target.asset_id, user);
    expect(r).toMatchObject({ ok: true, sha256_source: 'server_verified', detected_mime: 'image/png' });
    const rec = calls.find((c) => c.fn === 'svc_studio_asset_verified')!.args;
    const { createHash } = await import('node:crypto');
    expect(rec.p_sha256).toBe(createHash('sha256').update(PNG).digest('hex'));
    expect(rec).toMatchObject({ p_user: user, p_object_id: target.storage_object_id, p_etag: '"e1"', p_detected_mime: 'image/png' });
    const [url, init] = (fetchFn as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0];
    expect(url).toBe(`https://example.supabase.co/storage/v1/object/authenticated/content-studio/${target.storage_path}`);
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer eyJservice');
  });
  it('ETag 없음·다름·크기 불일치·상한 초과·없는 객체는 기록하지 않는다', async () => {
    for (const [res, err] of [
      [new Response(PNG, { status: 200 }), 'ETAG_UNAVAILABLE'],
      [new Response(PNG, { status: 200, headers: { etag: '"e2"' } }), 'OBJECT_CHANGED'],
      [new Response(PNG.slice(0, 9), { status: 200, headers: { etag: '"e1"' } }), 'SIZE_MISMATCH'],
      [new Response(PNG, { status: 200, headers: { etag: '"e1"', 'content-length': String(MAX_ASSET_BYTES + 1) } }), 'TOO_LARGE'],
      [new Response('nf', { status: 404 }), 'OBJECT_MISSING'],
    ] as const) {
      const { d, calls } = deps(res);
      expect(await verifyAsset(d, target.asset_id, user)).toEqual({ ok: false, error: err });
      expect(calls.some((c) => c.fn === 'svc_studio_asset_verified')).toBe(false);
    }
  });
  it('잘못된 id 는 저장소에 접근하지 않는다', async () => {
    const { d, fetchFn } = deps(new Response(PNG));
    expect(await verifyAsset(d, 'not-a-uuid', user)).toEqual({ ok: false, error: 'INVALID_INPUT' });
    expect(fetchFn).not.toHaveBeenCalled();
  });
  it('검증 모듈은 환경변수를 읽지 않는다(키는 함수가 주입)', () => {
    expect(readFileSync('netlify/lib/studio/assetVerify.ts', 'utf8')).not.toMatch(/process\.env/);
  });
});
