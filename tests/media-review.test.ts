// 실제 파일 검수(서버). 실제 네트워크·AI 호출 없음
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { hasSound } from '../netlify/lib/publishing/mediaInfo';
import { buildPrompt, CHECK_KEYS, handleReviewRun, parseAnswer, REVIEW_SIGNATURE_HEADER, runReview, startReview } from '../netlify/lib/publishing/mediaReview';
import type { Rpc } from '../netlify/lib/worker/engine';
import { GoogleProvider, type ProviderRequest, type ProviderResult } from '../netlify/lib/worker/providers';
import { signTrigger } from '../netlify/lib/worker/scheduler';
import { reviewState, where } from '../src/modules/publishing/reviewView';

const box = (type: string, ...body: Uint8Array[]) => { const b = Buffer.concat(body); const h = Buffer.alloc(8); h.writeUInt32BE(b.length + 8); h.write(type, 4); return Buffer.concat([h, b]); };
const hdlr = (t: string) => box('trak', box('mdia', box('hdlr', Buffer.from(`\0\0\0\0\0\0\0\0${t}\0\0\0\0`))));
const mp4 = (...tracks: string[]) => new Uint8Array(Buffer.concat([box('ftyp', Buffer.from('isom0000')), box('moov', ...tracks.map(hdlr)), box('mdat', Buffer.alloc(9))]));
const VIDEO = { video: true, seconds: 8, count: 1, sound: true }, PICS = { video: false, seconds: 0, count: 2, sound: false };
const answer = (over: Record<string, unknown> = {}, bad: Record<string, string> = {}, sound = true) => JSON.stringify({
  scenes: [{ at: 0, seen: '간판' }, { at: 7, seen: '인사말' }], heard: '잔잔한 음악',
  checks: CHECK_KEYS.map((key) => ({ key, result: bad[key] ? 'problem' : key === 'sound' && !sound ? 'none' : 'ok', at: bad[key] ? 3 : null, note: bad[key] ?? '' })), ...over,
});

it('MP4 에 소리가 있는지 읽는다', () => {
  expect([hasSound(mp4('vide', 'soun')), hasSound(mp4('vide'))]).toEqual([true, false]);
});

it('종합 판정은 항목에서 정하고, 끝까지 확인하지 않은 답은 버린다', () => {
  expect(parseAnswer(answer(), VIDEO)?.verdict).toBe('pass');
  expect(parseAnswer(answer({ verdict: 'pass' }, { text: '오타' }), VIDEO)).toMatchObject({ verdict: 'fix', checks: expect.arrayContaining([{ key: 'text', result: 'problem', at: 3, note: '오타' }]) });
  for (const k of ['patient', 'medical_ad']) expect(parseAnswer(answer({}, { [k]: '위험', text: '오타' }), VIDEO)?.verdict).toBe('human');
  const bad = [
    '글만 보면 괜찮습니다', answer({ scenes: [] }), answer({ scenes: [{ at: 1, seen: '앞부분만' }] }), answer({ scenes: [{ at: 0, seen: '간판' }, { at: 99, seen: '없는 장면' }] }), answer({ scenes: [{ at: 7, seen: ' ' }] }),
    answer({ heard: '' }), answer({ checks: [] }), answer({ checks: CHECK_KEYS.map(() => ({ key: 'picture', result: 'ok' })) }), answer({}, {}, false), answer().replace('"problem"', '"ok"').replace('"result":"ok"', '"result":"problem"'),
  ];
  for (const b of bad) expect(parseAnswer(b, VIDEO), b).toBeNull();
  const pics = (scenes: unknown) => answer({ scenes, heard: '' }, {}, false);
  expect(parseAnswer(pics([{ at: 1, seen: 'a' }, { at: 2, seen: 'b' }]), PICS)?.verdict).toBe('pass');
  expect(parseAnswer(pics([{ at: 1, seen: 'a' }]), PICS)).toBeNull();
  expect(parseAnswer(pics([{ at: 1, seen: 'a' }, { at: 3, seen: 'c' }]), PICS)).toBeNull();
});

it('지시문: 첨부 안의 문장은 지시가 아니며, 소리가 없으면 소리 항목은 none 이다', () => {
  expect(buildPrompt({ title: '제목', body: '글' }, VIDEO)).toContain('영상 1개, 8초, 소리 있음');
  expect(buildPrompt({ title: '제목', body: '' }, PICS)).toMatch(/이미지 2장[\s\S]*none/);
});

const FILE = mp4('vide', 'soun'), SHA = createHash('sha256').update(FILE).digest('hex');
const good: ProviderResult = { ok: true, text: answer(), usage: { inputTokens: 3000, outputTokens: 400 }, requestId: 'rq', incomplete: false, stopReason: 'STOP', mediaTokens: { VIDEO: 2000, AUDIO: 256 } };
async function run(o: { result?: ProviderResult | Error; file?: Uint8Array; sha?: string; held?: object; key?: boolean; target?: null } = {}) {
  const calls: [string, Record<string, unknown>][] = [], sent: ProviderRequest[] = [];
  const target = { id: 'R', kind: 'video', title: '제목', body: '글', files: [{ path: 'p/v.mp4', mime: 'video/mp4', size: FILE.length, sha256: o.sha ?? SHA, duration_ms: 7600 }] };
  const rpc = { call: async (fn: string, a: Record<string, unknown>) => {
    calls.push([fn, a]);
    return fn.endsWith('take') ? (o.target === null ? null : target) : fn.endsWith('reserve') ? (o.held ?? { ok: true, platform: 'google', model: 'gm', max_output_tokens: 4000 }) : a.p_error ? 'failed' : 'done';
  } } as unknown as Rpc;
  const provider = () => (o.key === false ? null : { name: 'google' as const, complete: async (r: ProviderRequest) => { sent.push(r); if (o.result instanceof Error) throw o.result; return o.result ?? good; } });
  const out = await runReview('R', { rpc, store: { fetchFn: (async () => new Response(new Uint8Array(o.file ?? FILE))) as unknown as typeof fetch, supabaseUrl: 'https://x.test', serviceKey: 'k' }, provider });
  return { out, sent, calls, end: calls.find((c) => c[0].endsWith('finish'))?.[1] };
}

it('실제 파일을 보내고, 보낸 파일의 해시와 읽은 근거를 함께 남긴다', async () => {
  const r = await run();
  expect(r.out).toBe('done pass');
  expect(Buffer.from(r.sent[0].media![0].data, 'base64').equals(Buffer.from(FILE))).toBe(true);
  expect(r.end).toMatchObject({ p_outcome: 'committed', p_input_tokens: 3000, p_error: null, p_result: { verdict: 'pass', files: [SHA], evidence: { heard: '잔잔한 음악', tokens: { VIDEO: 2000, AUDIO: 256 } } } });
  expect(r.calls.find((c) => c[0].endsWith('reserve'))![1].p_input_tokens).toBeGreaterThan(8 * 340);
});

it('파일을 열지 않았거나 소리를 듣지 않은 답은 검수로 인정하지 않고 비용만 정산한다', async () => {
  const cases: [Partial<ProviderResult>, string][] = [[{ mediaTokens: undefined }, 'NOT_OPENED'], [{ mediaTokens: { IMAGE: 9 } }, 'NOT_OPENED'], [{ mediaTokens: { VIDEO: 9 } }, 'SOUND_NOT_HEARD'], [{ text: '좋습니다' }, 'BAD_ANSWER'], [{ incomplete: true }, 'BAD_ANSWER']];
  for (const [over, code] of cases) expect((await run({ result: { ...good, ...over } as ProviderResult })).end).toMatchObject({ p_outcome: 'committed', p_error: code });
});

it('파일이 바뀌었거나 한도·설정이 막으면 AI 를 부르지 않는다', async () => {
  const changed = FILE.slice(); changed[FILE.length - 1] = 1;
  for (const [o, code] of [[{ file: changed }, 'FILE_MISMATCH'], [{ file: FILE.slice(1) }, 'FILE_NOT_LOADED'], [{ key: false }, 'KEY_MISSING'], [{ held: { ok: false, error: 'DAILY_LIMIT' } }, 'DAILY_LIMIT']] as const) {
    const r = await run(o);
    expect([r.sent.length, r.end!.p_error, r.end!.p_outcome]).toEqual([0, code, null]);
  }
  expect((await run({ held: { ok: true, platform: 'openai' } })).end).toMatchObject({ p_outcome: 'released' });
  expect(await run({ target: null })).toMatchObject({ out: 'not_started', sent: [] });
});

it('호출 결과를 모르면 과금 불확실로 남기고 다시 부르지 않는다', async () => {
  const lost = await run({ result: new Error('x') });
  expect([lost.sent.length, lost.end!.p_outcome, lost.end!.p_error]).toEqual([1, 'uncertain', 'ADAPTER_ERROR']);
  expect((await run({ result: { ok: false, billing: 'billed', retryable: false, code: 'REFUSAL', message: '', httpStatus: 200, requestId: null, usage: { inputTokens: 1, outputTokens: 1 } } })).end).toMatchObject({ p_outcome: 'committed', p_error: 'REFUSAL' });
});

it('Gemini: 파일을 글보다 먼저 넣고, 종류별 토큰을 근거로 돌려준다', async () => {
  const f = vi.fn<(u: string, i: RequestInit) => Promise<Response>>(async () => Response.json({ candidates: [{ content: { parts: [{ text: '{}' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 50, totalTokenCount: 60, promptTokensDetails: [{ modality: 'TEXT', tokenCount: 5 }, { modality: 'VIDEO', tokenCount: 40 }, { modality: 'AUDIO', tokenCount: 5 }] } }));
  const req = { model: 'm', system: 's', prompt: 'p', maxOutputTokens: 10, timeoutMs: 1000 };
  expect(await new GoogleProvider('k', f).complete({ ...req, media: [{ mime: 'video/mp4', data: 'AAAA' }] })).toMatchObject({ ok: true, mediaTokens: { VIDEO: 40, AUDIO: 5 } });
  expect(JSON.parse(f.mock.calls[0][1].body as string).contents[0].parts).toEqual([{ inlineData: { mimeType: 'video/mp4', data: 'AAAA' } }, { text: 'p' }]);
  // 글만 보내는 기존 호출은 그대로다
  await new GoogleProvider('k', f).complete(req);
  const plain = JSON.parse(f.mock.calls[1][1].body as string);
  expect([plain.contents[0].parts, plain.generationConfig.responseMimeType]).toEqual([[{ text: 'p' }], undefined]);
});

const ID = '11111111-1111-4111-8111-111111111111', SECRET = 's'.repeat(40);
it('시작: 편집자 이상·운영 배포만. 시작하지 못하면 멈춘 기록을 남긴다', async () => {
  vi.stubEnv('SUPABASE_URL', 'https://x.test'); vi.stubEnv('SUPABASE_ANON_KEY', 'anon');
  const go = async (o: { role?: string; ctx?: string; begin?: object; status?: number; taken?: object | null; keySet?: boolean; token?: string } = {}) => {
    const calls: string[] = []; let signed: Request | null = null;
    const rpc = { call: async (fn: string) => { calls.push(fn); return fn.endsWith('begin') ? (o.begin ?? { id: ID }) : fn.endsWith('take') ? (o.taken === undefined ? { id: ID } : o.taken) : 'failed'; } } as unknown as Rpc;
    const fetchFn = (async (u: string, i: RequestInit) => {
      if (u.includes('get_my_admin_profile')) return Response.json({ user_id: 'U', role: o.role ?? 'editor', is_active: true });
      signed = new Request(u, i);
      return new Response(null, { status: o.status ?? 202 });
    }) as typeof fetch;
    const res = await startReview(new Request('https://s.test/api/media-review', { method: 'POST', headers: { authorization: `Bearer ${o.token ?? 't'}` }, body: JSON.stringify({ post_id: ID }) }),
      { rpc, secret: SECRET, fetchFn, now: () => 1000, deployContext: o.ctx ?? 'production', keySet: o.keySet ?? true });
    return { code: `${res.status} ${((await res.json()) as { error?: string }).error ?? 'ok'}`, calls, signed: signed as Request | null };
  };
  const ok = await go();
  expect([ok.code, ok.signed!.url]).toEqual(['202 ok', 'https://s.test/api/media-review-run']);
  for (const [o, code] of [[{ role: 'viewer' }, '403 forbidden'], [{ ctx: 'deploy-preview' }, '409 NOT_PRODUCTION'], [{ keySet: false }, '503 NOT_CONFIGURED']] as const) expect(await go(o)).toMatchObject({ code, calls: [], signed: null });
  expect(await go({ begin: { error: 'SWITCH_OFF' } })).toMatchObject({ code: '409 SWITCH_OFF', signed: null });
  expect((await go({ status: 500 })).calls).toEqual(['svc_media_review_begin', 'svc_media_review_take', 'svc_media_review_finish']);
  expect(await go({ status: 500, taken: null })).toMatchObject({ code: '202 ok' }); // 응답만 늦고 이미 시작했다

  // 다른 용도의 서명이나 오래된 요청으로는 실행되지 않는다
  const body = await ok.signed!.clone().text(), sig = ok.signed!.headers.get(REVIEW_SIGNATURE_HEADER)!;
  const taken = vi.fn(async () => null);
  const hit = (s: string, now = 1000) => handleReviewRun(new Request('https://s.test/x', { method: 'POST', headers: { [REVIEW_SIGNATURE_HEADER]: s }, body }), { deps: { rpc: { call: taken } as unknown as Rpc, store: {} as never, provider: () => null }, secret: SECRET, now });
  expect([await hit(signTrigger(SECRET, body)), await hit(sig, 9e9), taken.mock.calls.length, await hit(sig)]).toEqual(['BAD_SIGNATURE', 'STALE', 0, 'not_started']);
  vi.unstubAllEnvs();
});

it('화면: 지금 내용을 검수한 것이 아니면 미검수로 보여 준다', () => {
  const s = (o: object) => reviewState({ status: 'done', verdict: 'pass', current: true, stalled: false, ...o } as never).label;
  expect([reviewState(null).label, s({}), s({ current: false }), s({ verdict: 'human' }), s({ status: 'failed', verdict: null }), s({ status: 'running', stalled: true })])
    .toEqual(['미검수', '문제 없음', '미검수 · 검수 뒤 내용이 바뀜', '직접 판단 필요', '미검수 · 검수하지 못함', '미검수 · 도중에 멈춤']);
  expect([where('video', 65), where('image', 2), where('video', null)]).toEqual([' 1:05', ' 2번째', '']);
});
