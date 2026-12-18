import { createHash } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchResult, ingestRunwayResult, inspectImage, type Resp } from '../netlify/lib/production/runwayResult';

// 시험 전용: 가상 허용 호스트·DNS·전송 대역(실제 네트워크·저장소 없음, 가상 값만)
vi.mock('../netlify/lib/production/runway-result-hosts', () => ({ RUNWAY_RESULT_HOSTS: ['img.example.test'] }));
const dns = vi.hoisted(() => ({ addrs: ['93.184.216.34'], delay: 0 }));
vi.mock('node:dns/promises', () => ({
  lookup: async () => (await new Promise((r) => setTimeout(r, dns.delay)), dns.addrs.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))),
}));
afterEach(() => (vi.unstubAllGlobals(), (dns.addrs = ['93.184.216.34']), (dns.delay = 0)));

const TASK = '11111111-2222-4333-8444-555555555555';
const CONTENT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ASSET = '99999999-8888-4777-8666-555555555555';
const OUT = 'https://img.example.test/out/x.png?sig=test';
const PATH = `${CONTENT}/${TASK}.png`;
const chunk = (t: string, d: Uint8Array) => {
  const b = Buffer.alloc(12 + d.length);
  b.writeUInt32BE(d.length);
  b.write(t, 4, 'latin1');
  b.set(d, 8);
  b.writeUInt32BE(crc32(b.subarray(4, 8 + d.length)), 8 + d.length);
  return b;
};
const ihdr = Buffer.from([0, 0, 0, 2, 0, 0, 0, 2, 8, 2, 0, 0, 0]); // 2x2 RGB 8bit
/** 실제 디코딩 가능한 2x2 PNG(가상 픽셀) */
const PNG = new Uint8Array(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr),
  chunk('IDAT', deflateSync(Buffer.alloc(2 * 7, 0x40))), chunk('IEND', new Uint8Array())]));
const SHA = createHash('sha256').update(PNG).digest('hex');

function transport(make: () => { status?: number; type?: string; body?: AsyncIterable<Uint8Array> | Uint8Array }) {
  const t = Object.assign(async (url: URL, ip: string): Promise<Resp> => {
    t.calls.push({ host: url.hostname, ip });
    const r = make();
    const one = r.body instanceof Uint8Array ? r.body : PNG;
    const body = r.body && !(r.body instanceof Uint8Array) ? r.body : (async function* () { yield one; })();
    return { status: r.status ?? 200, header: (n) => (n === 'content-type' ? (r.type ?? 'image/png') : ''), body, cancel: () => void t.cancelled++ };
  }, { calls: [] as { host: string; ip: string }[], cancelled: 0 });
  return t;
}

/** 모의 저장소: 업로드·등록·서버 검증(svc_studio_asset_*) 계약 */
function store(o: { upload?: number; register?: number; verifiedSha?: string; authz?: 'ok' | 'denied' | 'mismatch' } = {}) {
  const rpcCalls: string[] = [];
  const rpc = {
    call: async <T,>(fn: string, a: Record<string, unknown>) => (rpcCalls.push(fn), (fn === 'svc_studio_asset_target'
      ? { asset_id: ASSET, storage_path: PATH, storage_object_id: ASSET, storage_etag: '"e1"', file_size: PNG.length, mime_type: 'image/png' }
      : { asset_id: ASSET, sha256_source: a.p_sha256 === (o.verifiedSha ?? SHA) ? 'server_verified' : 'mismatch' }) as T),
  };
  const calls: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => (calls.push({ url, init }),
  url.includes('/object/authenticated/') ? new Response(PNG, { headers: { 'content-type': 'image/png', etag: '"e1"' } })
    : url.includes('/storage/') ? new Response('{}', { status: o.upload ?? 200 })
      : new Response(JSON.stringify({ asset_id: ASSET }), { status: o.register ?? 200 })));
  const tr = transport(() => ({}));
  const authorize = vi.fn(async () => o.authz ?? 'ok');
  const deps = { supabaseUrl: 'https://db.example.test/', anonKey: 'anon-test', userToken: 'user-test', userId: CONTENT, rpc, serviceKey: 'svc-test', authorize, transport: tr };
  return { deps, calls, rpcCalls, tr, authorize };
}
const task = (o = {}) => ({ ok: true, taskId: TASK, state: 'succeeded', outputs: [OUT], failureCode: null, ...o }) as never;

describe('Runway 결과 다운로드(대역 전송)', () => {
  it('URL 규칙 위반·비전역 DNS 는 연결 0회', async () => {
    const t = transport(() => ({}));
    for (const [u, code] of [
      ['http://img.example.test/a.png', 'URL_NOT_HTTPS'], ['https://u:p@img.example.test/a.png', 'URL_USERINFO'],
      ['https://img.example.test:8443/a.png', 'URL_PORT'], ['https://93.184.216.34/a.png', 'HOST_NOT_ALLOWED'],
      ['https://img.example.test.evil.test/a.png', 'HOST_NOT_ALLOWED'], ['https://x.img.example.test/a', 'HOST_NOT_ALLOWED'], ['nope', 'URL_INVALID'],
    ]) expect(await fetchResult(u, 1000, t)).toMatchObject({ ok: false, code });
    for (const addrs of [['169.254.169.254'], ['93.184.216.34', '10.0.0.1'], ['64:ff9b::a00:1'], []]) {
      dns.addrs = addrs;
      expect(await fetchResult(OUT, 1000, t)).toMatchObject({ code: 'PRIVATE_NETWORK' });
    }
    expect(t.calls).toHaveLength(0);
  });

  it('검증된 IP 로만 연결(호스트명 유지), DNS 단계 기한 초과면 연결 시작 안 함', async () => {
    const t = transport(() => ({}));
    expect(await fetchResult(OUT, 1000, t)).toMatchObject({ ok: true, width: 2, height: 2, sha256: SHA });
    expect(t.calls).toEqual([{ host: 'img.example.test', ip: '93.184.216.34' }]);
    dns.delay = 60;
    expect(await fetchResult(OUT, 10, t)).toMatchObject({ code: 'DEADLINE' });
    await new Promise((r) => setTimeout(r, 100));
    expect(t.calls).toHaveLength(1);
  });

  it('조기 거부(리다이렉트·HTTP 오류·MIME·크기)는 본문 취소', async () => {
    for (const [r, code] of [[{ status: 302 }, 'REDIRECT_BLOCKED'], [{ status: 500 }, 'RESULT_HTTP_500'], [{ type: 'text/html' }, 'MIME_NOT_ALLOWED']] as const) {
      const t = transport(() => r);
      expect(await fetchResult(OUT, 1000, t)).toMatchObject({ code });
      expect(t.cancelled).toBe(1);
    }
    let n = 0;
    const big = transport(() => ({ body: (async function* () { while (n++ < 40) yield new Uint8Array(1 << 20); })() }));
    expect(await fetchResult(OUT, 5000, big)).toMatchObject({ code: 'TOO_LARGE' });
    expect([big.cancelled, n]).toEqual([1, 16]);
    const slow = transport(() => ({ body: (async function* () { yield PNG; await new Promise((r) => setTimeout(r, 200)); })() }));
    expect(await fetchResult(OUT, 30, slow)).toMatchObject({ code: 'DEADLINE' });
  });

  it('이미지 구조 검증: 잘림·손상·꼬리·형식 불일치 거부', async () => {
    expect(inspectImage(PNG)).toEqual({ mime: 'image/png', width: 2, height: 2 });
    const bad = Uint8Array.from(PNG);
    bad[40] ^= 0xff; // IDAT 손상 → CRC 불일치
    for (const b of [PNG.subarray(0, PNG.length - 12), PNG.subarray(0, 50), bad, new Uint8Array([...PNG, 0]), new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0])]) {
      expect(inspectImage(b)).toBeNull();
      expect(await fetchResult(OUT, 1000, transport(() => ({ body: b })))).toMatchObject({ code: 'IMAGE_INVALID' });
    }
    const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 3, 0, 4, 1, 1, 0x11, 0, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0, 0x12, 0xff, 0xd9]);
    expect(inspectImage(jpg)).toEqual({ mime: 'image/jpeg', width: 4, height: 3 });
    expect(inspectImage(jpg.subarray(0, 20))).toBeNull();
    expect(await fetchResult(OUT, 1000, transport(() => ({ body: jpg })))).toMatchObject({ code: 'MIME_MISMATCH' });
  });
});

describe('Runway 결과 저장·검증(모의 저장소)', () => {
  it('권한 거부·승인 매핑 불일치·인가 예외·미성공·출력 수 오류는 다운로드 없이 거부', async () => {
    for (const [authz, code] of [['denied', 'FORBIDDEN'], ['mismatch', 'NOT_APPROVED_TASK']] as const) {
      const s = store({ authz });
      expect(await ingestRunwayResult(s.deps, CONTENT, task())).toMatchObject({ code, completed: false });
      expect([s.tr.calls.length, s.calls.length]).toEqual([0, 0]);
      expect(s.authorize).toHaveBeenCalledWith(CONTENT, TASK);
    }
    const s = store();
    s.authorize.mockRejectedValueOnce(new Error('db down'));
    expect(await ingestRunwayResult(s.deps, CONTENT, task())).toMatchObject({ code: 'FORBIDDEN' });
    expect(await ingestRunwayResult(s.deps, CONTENT, task({ state: 'in_progress' }))).toMatchObject({ code: 'NOT_SUCCEEDED' });
    expect(await ingestRunwayResult(s.deps, CONTENT, task({ outputs: [OUT, OUT] }))).toMatchObject({ code: 'OUTPUT_COUNT' });
    expect([s.tr.calls.length, s.calls.length]).toEqual([0, 0]);
  });

  it('정상: 사용자 권한 업로드(덮어쓰기 금지) → 등록(폭·높이) → server_verified 일 때만 완료', async () => {
    const { deps, calls, rpcCalls } = store();
    expect(await ingestRunwayResult(deps, CONTENT, task())).toEqual({ ok: true, assetId: ASSET, sha256: SHA, mime: 'image/png', size: PNG.length, completed: true });
    expect(calls[0].url).toBe(`https://db.example.test/storage/v1/object/content-studio/${PATH}`);
    expect(calls[0].init.headers).toMatchObject({ authorization: 'Bearer user-test', 'x-upsert': 'false' });
    expect(JSON.parse(String(calls[1].init.body))).toMatchObject({ p_storage_path: PATH, p_sha256: SHA, p_width: 2, p_height: 2 });
    expect(rpcCalls).toEqual(['svc_studio_asset_target', 'svc_studio_asset_verified']);
  });

  it('검증 실패는 미완료(최종본 게이트 제외는 studio_test ASSET_HASH_MISMATCH), 같은 경로·다른 확장자 중복은 DUPLICATE', async () => {
    expect(await ingestRunwayResult(store({ verifiedSha: '0'.repeat(64) }).deps, CONTENT, task()))
      .toEqual({ ok: false, code: 'VERIFY_MISMATCH', assetId: ASSET, completed: false });
    const dup = store({ upload: 409 });
    expect(await ingestRunwayResult(dup.deps, CONTENT, task())).toMatchObject({ code: 'DUPLICATE' });
    expect(dup.calls.some((c) => c.url.includes('/rpc/'))).toBe(false);
    const stem = store({ register: 409 });
    expect(await ingestRunwayResult(stem.deps, CONTENT, task())).toMatchObject({ code: 'DUPLICATE', completed: false });
    expect(stem.rpcCalls).toEqual([]);
  });
});
