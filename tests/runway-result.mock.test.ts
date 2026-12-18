import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchResult, ingestRunwayResult } from '../netlify/lib/production/runwayResult';

// 시험 전용: 가상 허용 호스트·DNS·전역 fetch 대역(실제 네트워크·저장소 없음, 가상 값만)
vi.mock('../netlify/lib/production/runway-result-hosts', () => ({ RUNWAY_RESULT_HOSTS: ['img.example.test'] }));
const dns = vi.hoisted(() => ({ addr: '93.184.216.34' }));
vi.mock('node:dns/promises', () => ({ lookup: async () => [{ address: dns.addr, family: 4 }] }));
afterEach(() => (vi.unstubAllGlobals(), (dns.addr = '93.184.216.34')));

const TASK = '11111111-2222-4333-8444-555555555555';
const CONTENT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ASSET = '99999999-8888-4777-8666-555555555555';
const OUT = 'https://img.example.test/out/x.png?sig=test';
const PATH = `${CONTENT}/${TASK}.png`;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const SHA = createHash('sha256').update(PNG).digest('hex');
const img = (b: BodyInit, type = 'image/png', etag = '') => new Response(b, { headers: { 'content-type': type, ...(etag && { etag }) } });
const task = (o = {}) => ({ ok: true, taskId: TASK, state: 'succeeded', outputs: [OUT], failureCode: null, ...o }) as never;
const target = { contentId: CONTENT, approvedTaskId: TASK };

function fake(route: (url: string) => Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => (calls.push({ url, init }), route(url)));
  return calls;
}

/** 모의 저장소: 업로드·등록·서버 검증(svc_studio_asset_*) 계약 */
function store(upload = 200, verifiedSha = SHA) {
  const rpcCalls: string[] = [];
  const rpc = {
    call: async <T,>(fn: string, a: Record<string, unknown>) => (rpcCalls.push(fn), (fn === 'svc_studio_asset_target'
      ? { asset_id: ASSET, storage_path: PATH, storage_object_id: ASSET, storage_etag: '"e1"', file_size: PNG.length, mime_type: 'image/png' }
      : { asset_id: ASSET, sha256_source: a.p_sha256 === verifiedSha ? 'server_verified' : 'mismatch' }) as T),
  };
  const calls = fake((url) =>
    url === OUT ? img(PNG)
      : url.includes('/object/authenticated/') ? img(PNG, 'image/png', '"e1"')
        : url.includes('/storage/') ? new Response('{}', { status: upload })
          : new Response(JSON.stringify({ asset_id: ASSET })));
  const deps = { supabaseUrl: 'https://db.example.test/', anonKey: 'anon-test', userToken: 'user-test', userId: CONTENT, rpc, serviceKey: 'svc-test' };
  return { deps, calls, rpcCalls };
}

describe('Runway 결과 다운로드(mock 전송)', () => {
  it('URL 규칙 위반·사설 DNS 는 fetch 0회로 차단', async () => {
    const calls = fake(() => img(PNG));
    for (const [u, code] of [
      ['http://img.example.test/a.png', 'URL_NOT_HTTPS'], ['https://u:p@img.example.test/a.png', 'URL_USERINFO'],
      ['https://img.example.test:8443/a.png', 'URL_PORT'], ['https://93.184.216.34/a.png', 'HOST_NOT_ALLOWED'],
      ['https://img.example.test.evil.test/a.png', 'HOST_NOT_ALLOWED'], ['https://x.img.example.test/a', 'HOST_NOT_ALLOWED'], ['nope', 'URL_INVALID'],
    ]) expect(await fetchResult(u)).toMatchObject({ ok: false, code });
    dns.addr = '169.254.169.254';
    expect(await fetchResult(OUT)).toMatchObject({ code: 'PRIVATE_NETWORK' });
    expect(calls).toHaveLength(0);
  });

  it('리다이렉트 거부·인증 헤더 미전송', async () => {
    const calls = fake(() => new Response(null, { status: 302, headers: { location: 'https://10.0.0.1/' } }));
    expect(await fetchResult(OUT)).toMatchObject({ code: 'REDIRECT_BLOCKED' });
    expect(calls[0].init.redirect).toBe('manual');
    expect(JSON.stringify(calls[0].init.headers)).not.toMatch(/authorization/i);
  });

  it('MIME·15MB 스트리밍 상한·deadline·SHA-256', async () => {
    fake(() => img(PNG, 'text/html'));
    expect(await fetchResult(OUT)).toMatchObject({ code: 'MIME_NOT_ALLOWED' });
    fake(() => img(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])));
    expect(await fetchResult(OUT)).toMatchObject({ code: 'MIME_MISMATCH' });
    const chunk = new Uint8Array(1024 * 1024);
    chunk.set(PNG);
    let n = 0;
    fake(() => img(new ReadableStream({ pull: (c) => (n++ < 16 ? c.enqueue(chunk) : c.close()) })));
    expect(await fetchResult(OUT)).toMatchObject({ code: 'TOO_LARGE' });
    expect(n).toBeLessThanOrEqual(17);
    fake(() => img(new ReadableStream({ start: (c) => c.enqueue(PNG) })));
    expect(await fetchResult(OUT, 50)).toMatchObject({ code: 'DEADLINE' });
    fake(() => img(PNG));
    expect(await fetchResult(OUT)).toMatchObject({ ok: true, mime: 'image/png', sha256: SHA });
  });
});

describe('Runway 결과 저장·검증(모의 저장소)', () => {
  it('승인 작업 불일치·미성공·출력 수 오류는 전송 없이 거부', async () => {
    const { deps, calls } = store();
    expect(await ingestRunwayResult(deps, target, task({ taskId: CONTENT }))).toMatchObject({ code: 'NOT_APPROVED_TASK' });
    expect(await ingestRunwayResult(deps, target, task({ state: 'in_progress' }))).toMatchObject({ code: 'NOT_SUCCEEDED' });
    expect(await ingestRunwayResult(deps, target, task({ outputs: [OUT, OUT] }))).toMatchObject({ code: 'OUTPUT_COUNT' });
    expect(calls).toHaveLength(0);
  });

  it('정상: 사용자 권한 업로드(덮어쓰기 금지) → 등록 → server_verified 일 때만 완료', async () => {
    const { deps, calls, rpcCalls } = store();
    expect(await ingestRunwayResult(deps, target, task())).toEqual({ ok: true, assetId: ASSET, sha256: SHA, mime: 'image/png', size: PNG.length, completed: true });
    expect(calls[1].url).toBe(`https://db.example.test/storage/v1/object/content-studio/${PATH}`);
    expect(calls[1].init.headers).toMatchObject({ authorization: 'Bearer user-test', 'x-upsert': 'false' });
    expect(JSON.parse(String(calls[2].init.body))).toMatchObject({ p_storage_path: PATH, p_sha256: SHA, p_role: 'other', p_size: PNG.length });
    expect(rpcCalls).toEqual(['svc_studio_asset_target', 'svc_studio_asset_verified']);
  });

  it('검증 불일치는 미완료, 재수신은 DUPLICATE(등록 없음)', async () => {
    expect(await ingestRunwayResult(store(200, '0'.repeat(64)).deps, target, task())).toEqual({ ok: false, code: 'VERIFY_MISMATCH', assetId: ASSET, completed: false });
    const dup = store(409);
    expect(await ingestRunwayResult(dup.deps, target, task())).toMatchObject({ code: 'DUPLICATE', completed: false });
    expect(dup.calls.some((c) => c.url.includes('/rpc/'))).toBe(false);
  });
});
