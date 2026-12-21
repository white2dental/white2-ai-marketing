// 자산 적재 코어 — 모의 HTTP·인증·검증기(실제 Storage·DB 아님). 이미지는 코드로 만든 비환자 단색 PNG(CRC 0)
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { ingestPath, ingestVerifiedPng, readPngSize, type IngestDeps } from '../netlify/lib/studio/assetIngest';
import type { VerifyResult } from '../netlify/lib/studio/assetVerify';

const ch = (t: string, d: Buffer) => Buffer.concat([Buffer.from([0, 0, 0, d.length]), Buffer.from(t), d, Buffer.alloc(4)]);
const png = () => new Uint8Array(Buffer.concat([Buffer.from([0x89, 80, 78, 71, 13, 10, 26, 10]),
  ch('IHDR', Buffer.from([0, 0, 0, 8, 0, 0, 0, 8, 8, 2, 0, 0, 0])), ch('IDAT', deflateSync(Buffer.alloc(200, 90))),
  Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 0xae, 0x42, 0x60, 0x82])]));
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const CID = '11111111-2222-4333-8444-555555555555';
const AID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const UID = '00000000-0000-4000-8000-000000000004';
const SHA = sha(png());
const input = { contentId: CID, bytes: png(), sha256: SHA, source: 'fixture', nonPatient: true as const };
const json = (s: number, b: unknown = {}) => new Response(JSON.stringify(b), { status: s });
const row = (src: string, h = SHA) => json(200, [{ id: AID, sha256: h, sha256_source: src }]);
const OK: VerifyResult = { ok: true, asset_id: AID, sha256_source: 'server_verified', detected_mime: 'image/png' };
type User = Awaited<ReturnType<IngestDeps['resolveUser']>>;
type R = { stage?: Response; lookup?: Response[]; upload?: Response; register?: Response; user?: User };

function setup(r: R = {}, v = OK) {
  const lookups = r.lookup ?? [json(200, [])];
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (url.includes('/studio_briefs')) return r.stage ?? json(200, [{ stage: 'production' }]);
    if (url.includes('/content_assets')) return lookups.shift() ?? json(200, []);
    if (url.includes('/storage/')) return r.upload ?? json(200);
    return r.register ?? json(200, { asset_id: AID });
  }) as typeof fetch;
  const verify = vi.fn(async (): Promise<VerifyResult> => v);
  const resolveUser = vi.fn(async () => (r.user === undefined ? { userId: UID, role: 'editor' } : r.user));
  const deps: IngestDeps = { fetchFn, supabaseUrl: 'https://x.supabase.co/', anonKey: 'anon', userToken: 'jwt', resolveUser, verify };
  return { deps, calls, verify, resolveUser, run: (p = {}) => ingestVerifiedPng(deps, { ...input, ...p } as never) };
}

describe('assetIngest 코어', () => {
  it('토큰→사용자→건 단계→업로드→등록→같은 사용자로 검증, 사용자 토큰만', async () => {
    expect(readPngSize(png().slice(0, -1))).toBeNull();
    const path = ingestPath(CID, SHA);
    expect(path).toMatch(new RegExp(`^${CID}/[0-9a-f-]{36}\\.png$`));
    const s = setup();
    expect(await s.run()).toEqual({ ok: true, asset_id: AID, storage_path: path, sha256: SHA, width: 8, height: 8, reused: false });
    expect(s.resolveUser).toHaveBeenCalledWith('jwt');
    expect(s.calls.map((c) => c.url.slice(21))).toEqual([`/rest/v1/studio_briefs?select=stage&content_id=eq.${CID}`,
      expect.stringContaining('&storage_path='), `/storage/v1/object/content-studio/${path}`, '/rest/v1/rpc/studio_register_asset']);
    for (const c of s.calls) expect(c.init.headers).toMatchObject({ authorization: 'Bearer jwt', apikey: 'anon' });
    expect(s.calls[2].init.headers).toMatchObject({ 'x-upsert': 'false' });
    expect(JSON.parse(String(s.calls[3].init.body))).toMatchObject({ p_sensitivity: 'none', p_sha256: SHA });
    expect(s.verify).toHaveBeenCalledWith(AID, UID);
  });

  it('바이트 스냅샷: 호출 중 원본 변조와 무관하게 같은 바이트 업로드', async () => {
    const bytes = png();
    let up = '';
    const s = setup();
    const orig = s.deps.fetchFn;
    s.deps.fetchFn = (async (url: string, init: RequestInit) => {
      bytes.fill(0);
      if (init.body instanceof Blob) up = sha(new Uint8Array(await init.body.arrayBuffer()));
      return orig(url, init);
    }) as typeof fetch;
    expect(await s.run({ bytes })).toMatchObject({ ok: true });
    expect(up).toBe(SHA);
  });

  it.each([
    [{ nonPatient: false }, 'input', 'NON_PATIENT_REQUIRED'], [{ sha256: 'f'.repeat(64) }, 'input', 'SHA256_MISMATCH'],
    [{ role: 'clinical_photo' }, 'input', 'ROLE_NOT_ALLOWED'], [{ bytes: new Uint8Array([0xff, 0xd8, 0xff, 0]) }, 'input', 'NOT_PNG'],
    [{ user: null }, 'auth', 'FORBIDDEN'], [{ user: { userId: UID, role: 'viewer' } }, 'auth', 'FORBIDDEN'],
    [{ user: { userId: 'x', role: 'owner' } }, 'auth', 'FORBIDDEN'], [{ user: 'unreachable' }, 'auth', 'AUTH_UNREACHABLE'],
  ])('입력·사용자 거부 %o → HTTP·검증 없음', async (p, stage, error) => {
    const s = setup(p as R);
    expect(await s.run(p)).toEqual({ ok: false, stage, error });
    expect(s.calls).toHaveLength(0);
  });

  it.each([
    [json(200, []), 'CONTENT_NOT_FOUND'], [json(200, [{ stage: 'approved' }]), 'CONTENT_CLOSED'],
    [json(200, [{ stage: 'withdrawn' }]), 'CONTENT_CLOSED'], [json(401), 'FORBIDDEN'],
  ])('종료·미존재 건 %# → 업로드·재사용·검증 없음', async (stage, error) => {
    const s = setup({ stage, lookup: [row('server_verified')] });
    expect(await s.run()).toEqual({ ok: false, stage: 'lookup', error });
    expect(s.calls).toHaveLength(1);
    expect(s.verify).not.toHaveBeenCalled();
  });

  it('재사용(객체 409·동시 등록 23505·기존 행)도 항상 같은 사용자로 재검증', async () => {
    const cases = [setup({ upload: json(400, { statusCode: '409', error: 'Duplicate' }) }),
      setup({ lookup: [json(200, []), row('client_declared')], register: json(409, { code: '23505' }) }),
      setup({ lookup: [row('server_verified')] }), setup({ lookup: [row('client_declared')] })];
    for (const s of cases) {
      expect(await s.run()).toMatchObject({ ok: true, asset_id: AID, reused: true });
      expect(s.verify).toHaveBeenCalledWith(AID, UID);
    }
    expect(cases[2].calls).toHaveLength(2); // 업로드·등록 없음
  });

  it('실패 차단: 정책 403·경합·중복 행·등록 거부·재검증 거부·불일치·지문 충돌·예외·단절', async () => {
    const no = setup({ upload: json(403) });
    expect(await no.run()).toEqual({ ok: false, stage: 'upload', error: 'FORBIDDEN' });
    const race = { lookup: [json(200, []), json(500)], register: json(409, { code: '23505' }) };
    expect(await setup(race).run()).toMatchObject({ error: 'REGISTER_RACE_LOOKUP_FAILED' });
    expect(await setup({ lookup: [json(200, [{}, {}])] }).run()).toMatchObject({ ok: false, error: 'LOOKUP_FAILED' });
    expect(await setup({ register: json(400, { code: '22023' }) }).run()).toMatchObject({ ok: false, error: 'DB_22023' });
    for (const error of ['RECORD_FAILED', 'OBJECT_CHANGED']) {
      expect(await setup({ lookup: [row('server_verified')] }, { ok: false, error }).run()).toEqual({ ok: false, stage: 'verify', error, asset_id: AID });
    }
    for (const s of [setup({}, { ...OK, sha256_source: 'mismatch' }), setup({}, { ...OK, asset_id: CID }), setup({ lookup: [row('mismatch')] })]) {
      expect(await s.run()).toMatchObject({ ok: false, stage: 'verify', error: 'SERVER_MISMATCH' });
    }
    expect(await setup({ lookup: [row('client_declared', 'a'.repeat(64))] }).run()).toMatchObject({ error: 'PATH_SHA_CONFLICT' });
    const thrown = setup();
    thrown.verify.mockRejectedValueOnce(new Error('x'));
    expect(await thrown.run()).toMatchObject({ ok: false, error: 'VERIFY_FAILED' });
    const down = setup();
    down.deps.fetchFn = (async () => { throw new Error('down'); }) as typeof fetch;
    expect(await down.run()).toEqual({ ok: false, stage: 'lookup', error: 'LOOKUP_FAILED' });
  });
});
