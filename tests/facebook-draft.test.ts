// 전부 모의 응답·가상 데이터. 실제 Meta 호출과 게시는 없다.
import { readdirSync, readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { type AttemptEnd, type DraftState, type DraftStore, sendFacebookDraft } from '../netlify/lib/publishing/facebookDraft';

const SECRET = 'virtual-page-token', PAGE = '1421533938069657', POST = `${PAGE}_900`;
const j = (status: number, v: unknown) => new Response(JSON.stringify(v), { status });
const state = (): DraftState => ({
  campaign: { content_id: 'c1', status: 'ready', publish_plan_id: 'p1' },
  plan: {
    id: 'p1', content_id: 'c1', manifest_id: 'm1', status: 'draft', snapshot_sha256: 'h1',
    snapshot: {
      schema: 'w2.publish_plan.v1', content_id: 'c1', manifest_id: 'm1', manifest_sha256: 'mh', version_id: 'v1', channel: 'facebook_page',
      account_ref: null, caption: '가상 안내 문구', hashtags: ['시험', '#모의'], link_url: 'https://example.com/a', cta: '자세히',
    },
  },
  snapshot_sha256_now: 'h1', latest_plan_id: 'p1',
  check: { ok: true, reasons: [], manifest_id: 'm1', manifest_sha256: 'mh', version_id: 'v1' },
});
/** 계약대로 동작하는 메모리 저장소(시험 전용) */
function memory(s: DraftState | null = state()) {
  const rows = new Map<string, AttemptEnd | 'sending'>();
  const store: DraftStore = {
    load: async () => structuredClone(s),
    claim: async (a) => {
      const row = rows.get(a.manifest_id);
      if (row && (row === 'sending' || row.status !== 'not_sent')) return false;
      rows.set(a.manifest_id, 'sending');
      return true;
    },
    finish: async (id, end) => { rows.set(id, end); },
  };
  return { rows, store };
}
function meta(o: { feed?: () => Response; read?: () => Response; me?: () => Response } = {}) {
  const posts: { url: string; init: RequestInit }[] = [];
  const f = (async (u: string, init: RequestInit = {}) => {
    const url = new URL(u);
    expect(url.origin + url.pathname).toMatch(/^https:\/\/graph\.facebook\.com\/v27\.0\//);
    expect(u).not.toContain(SECRET);
    expect(init.redirect).toBe('error');
    expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${SECRET}`);
    if (init.method === 'POST') { posts.push({ url: u, init }); return (o.feed ?? (() => j(200, { id: POST })))(); }
    if (url.pathname.endsWith('/me')) return (o.me ?? (() => j(200, { id: PAGE, name: '가상 페이지' })))();
    if (url.pathname.endsWith(POST)) return (o.read ?? (() => j(200, { id: POST, is_published: false })))();
    return j(200, { id: url.pathname.split('/').pop() });
  }) as typeof fetch;
  return { f, posts };
}
const run = async (store: DraftStore, f: typeof fetch) => {
  const r = await sendFacebookDraft('p1', store, f);
  expect(JSON.stringify(r)).not.toMatch(/virtual-page-token|원문/);
  return r;
};
beforeEach(() => vi.stubEnv('FACEBOOK_PAGE_ACCESS_TOKEN', SECRET));
afterEach(() => vi.unstubAllEnvs());

it('승인된 문구를 고정 페이지에 미게시로 1회만 보낸다', async () => {
  const { store, rows } = memory(), { f, posts } = meta();
  const end = { status: 'draft_created', code: 'DRAFT_VERIFIED', post_id: POST };
  expect(await run(store, f)).toEqual(end);
  expect(rows.get('m1')).toEqual(end);
  expect(posts.map((p) => p.url)).toEqual([`https://graph.facebook.com/v27.0/${PAGE}/feed`]);
  expect(JSON.parse(posts[0].init.body as string)).toEqual({ message: '가상 안내 문구\n\n자세히\nhttps://example.com/a\n\n#시험 #모의', published: false });
  expect(await run(store, f)).toMatchObject({ status: 'blocked', code: 'ALREADY_ATTEMPTED' });
  expect(posts).toHaveLength(1);
});

it('동시에 두 번 눌러도 1회만 보낸다', async () => {
  const { store } = memory(), { f, posts } = meta();
  const r = await Promise.all([run(store, f), run(store, f)]);
  expect(r.map((x) => x.status).sort()).toEqual(['blocked', 'draft_created']);
  expect(posts).toHaveLength(1);
});

const bad: [string, (s: DraftState) => void][] = [
  ['CAMPAIGN_NOT_READY', (s) => { s.campaign.status = 'awaiting_owner'; }],
  ['CAMPAIGN_NOT_READY', (s) => { s.campaign.publish_plan_id = 'p2'; }],
  ['PLAN_CANCELLED', (s) => { s.plan.status = 'cancelled'; }],
  ['PLAN_SUPERSEDED', (s) => { s.latest_plan_id = 'p2'; }],
  ['NOT_PUBLISHABLE', (s) => { s.check = { ...s.check, ok: false, reasons: ['MANIFEST_REVOKED'] }; }],
  ['SNAPSHOT_CHANGED', (s) => { s.snapshot_sha256_now = 'h2'; }],
  ['NOT_CURRENT_APPROVAL', (s) => { s.check.manifest_id = 'm2'; }],
  ['NOT_CURRENT_APPROVAL', (s) => { s.check.version_id = 'v2'; }],
  ['NOT_CURRENT_APPROVAL', (s) => { s.check.manifest_sha256 = 'other'; }],
  ['WRONG_CHANNEL', (s) => { s.plan.snapshot.channel = 'threads'; }],
  ['WRONG_ACCOUNT', (s) => { s.plan.snapshot.account_ref = '999'; }],
  ['EMPTY_TEXT', (s) => { Object.assign(s.plan.snapshot, { caption: ' ', hashtags: [], link_url: null, cta: null }); }],
  ['SENSITIVE_TEXT', (s) => { s.plan.snapshot.caption = `문의 ${['010', '0000', '0000'].join('-')}`; }],
];
it.each(bad)('보내기 전 차단: %s', async (code, change) => {
  const s = state();
  change(s);
  const fetchFn = vi.fn();
  expect(await run(memory(s).store, fetchFn)).toMatchObject({ status: 'blocked', code });
  expect(fetchFn).not.toHaveBeenCalled();
});

it.each(bad)('선점 뒤 바뀌면 보내지 않는다: %s', async (code, change) => {
  const s = state(), { store, rows } = memory(s), { f, posts } = meta();
  const claim = store.claim;
  store.claim = async (a) => { const ok = await claim(a); change(s); return ok; };
  expect(await run(store, f)).toMatchObject({ status: 'not_sent', code });
  expect(rows.get('m1')).toMatchObject({ status: 'not_sent' });
  expect(posts).toHaveLength(0);
});

it('토큰 없음·상태 조회 실패·다른 페이지·선점 실패는 보내지 않는다', async () => {
  const { f, posts } = meta();
  expect(await run(memory(null).store, f)).toMatchObject({ code: 'PLAN_NOT_FOUND' });
  expect(await run({ ...memory().store, load: () => Promise.reject(new Error('원문')) }, f)).toMatchObject({ code: 'STATE_UNAVAILABLE' });
  expect(await run({ ...memory().store, claim: () => Promise.reject(new Error('원문')) }, f)).toMatchObject({ code: 'CLAIM_FAILED' });
  const other = meta({ me: () => j(200, { id: '999', name: '다른 페이지' }) });
  expect(await run(memory().store, other.f)).toMatchObject({ status: 'blocked', code: 'ACCOUNT_MISMATCH' });
  vi.stubEnv('FACEBOOK_PAGE_ACCESS_TOKEN', '');
  expect(await run(memory().store, f)).toMatchObject({ code: 'NOT_CONFIGURED' });
  expect(posts.length + other.posts.length).toBe(0);
});

const err = (status: number, code: number) => () => j(status, { error: { code, message: `원문 ${SECRET}` } });
it.each<[string, () => Response]>([
  ['NO_RESPONSE', () => { throw new Error(`원문 ${SECRET}`); }],
  ['NO_RESPONSE', () => new Response('원문', { status: 502 })],
  ['BAD_RESPONSE', err(500, 2)],
  ['BAD_RESPONSE', err(500, 190)],
  ['BAD_RESPONSE', err(400, 1)],
  ['BAD_RESPONSE', () => j(200, { id: '999_1' })],
  ['BAD_RESPONSE', () => j(200, null)],
])('결과가 불확실하면 다시 보내지 않는다: %s (%#)', async (code, feed) => {
  const { store } = memory(), { f, posts } = meta({ feed });
  expect(await run(store, f)).toEqual({ status: 'uncertain', code, post_id: null });
  expect(await run(store, f)).toMatchObject({ code: 'ALREADY_ATTEMPTED' });
  expect(posts).toHaveLength(1);
});

it.each<[string, number, Record<string, unknown>, string | null]>([
  ['게시물 id', 400, { id: POST }, POST],
  ['게시물 id(403)', 403, { id: POST }, POST],
  ['게시물 id(200)', 200, { id: POST }, POST],
  ['형식이 다른 id', 400, { id: '999_1' }, null],
  ['post_id', 400, { post_id: POST }, null],
  ['success', 400, { success: true }, null],
])('거부 코드와 성공 신호가 섞이면 불확실로 남기고 다시 보내지 않는다: %s', async (_, status, extra, post_id) => {
  const { store, rows } = memory();
  const { f, posts } = meta({ feed: () => j(status, { ...extra, error: { code: 190, message: `원문 ${SECRET}` } }) });
  const end = { status: 'uncertain', code: 'BAD_RESPONSE', post_id };
  expect(await run(store, f)).toEqual(end);
  expect(rows.get('m1')).toEqual(end);
  expect(await run(store, f)).toMatchObject({ status: 'blocked', code: 'ALREADY_ATTEMPTED' });
  expect(posts).toHaveLength(1);
});

it.each([[190, 'TOKEN_INVALID'], [200, 'PERMISSION_DENIED'], [100, 'API_ERROR'], [4, 'RATE_LIMITED']])('명확한 거부(%i)만 다시 시도할 수 있다', async (n, code) => {
  const { store } = memory();
  expect(await run(store, meta({ feed: err(400, n) }).f)).toEqual({ status: 'not_sent', code, post_id: null });
  expect(await run(store, meta().f)).toMatchObject({ status: 'draft_created' });
});

it('미게시 재확인 실패·공개 상태·결과 저장 실패를 구분하고 재전송하지 않는다', async () => {
  for (const [read, code] of [[err(500, 2), 'DRAFT_UNVERIFIED'], [() => j(200, { id: POST, is_published: true }), 'UNEXPECTEDLY_PUBLISHED']] as const) {
    const { store } = memory();
    expect(await run(store, meta({ read }).f)).toEqual({ status: 'draft_created', code, post_id: POST });
    expect(await run(store, meta().f)).toMatchObject({ code: 'ALREADY_ATTEMPTED' });
  }
  const { store } = memory(), { f, posts } = meta();
  store.finish = () => Promise.reject(new Error('원문'));
  expect(await run(store, f)).toEqual({ status: 'uncertain', code: 'RESULT_NOT_SAVED', post_id: POST });
  expect(await run(store, f)).toMatchObject({ code: 'ALREADY_ATTEMPTED' });
  expect(posts).toHaveLength(1);
});

it('배포 함수에서 부르지 않는다(미연동)', () => {
  const files = ['netlify/functions', 'netlify/lib'].flatMap((d) => readdirSync(d, { recursive: true }).map((x) => `${d}/${String(x)}`));
  const users = files.filter((x) => x.endsWith('.ts') && !x.endsWith('/facebookDraft.ts') && readFileSync(x, 'utf8').includes('facebookDraft'));
  expect(users).toEqual([]);
});
