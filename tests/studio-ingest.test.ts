// 적재 코어 — 모의 HTTP·인증·검증기. 이미지는 코드로 만든 비환자 단색 PNG(유효 CRC)
import { createHash } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { ingestPath, ingestVerifiedPng, readPngSize, type IngestDeps } from '../netlify/lib/studio/assetIngest';
import type { VerifyResult } from '../netlify/lib/studio/assetVerify';

const u32 = (n: number) => Buffer.from(new Uint32Array([n]).buffer).reverse();
const ch = (t: string, d: Buffer) => Buffer.concat([u32(d.length), Buffer.from(t), d, u32(crc32(Buffer.concat([Buffer.from(t), d])))]);
const png = () => new Uint8Array(Buffer.concat([Buffer.from([0x89, 80, 78, 71, 13, 10, 26, 10]),
  ch('IHDR', Buffer.from([0, 0, 0, 8, 0, 0, 0, 8, 8, 2, 0, 0, 0])), ch('IDAT', deflateSync(Buffer.alloc(200, 90))), ch('IEND', Buffer.alloc(0))]));
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const CID = '11111111-2222-4333-8444-555555555555';
const AID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const UID = '00000000-0000-4000-8000-000000000004';
const SHA = sha(png());
const input = { contentId: CID, bytes: png(), sha256: SHA, source: 'fixture', nonPatient: true as const };
const json = (s: number, b: unknown = {}) => new Response(JSON.stringify(b), { status: s });
const row = (src: string, x = {}) => json(200, [{ id: AID, content_id: CID, sha256: SHA, sha256_source: src, ...x }]);
const live = () => json(200, [{ stage: 'production' }]);
const OK: VerifyResult = { ok: true, asset_id: AID, sha256_source: 'server_verified', detected_mime: 'image/png' };
type R = { stage?: Response[]; lookup?: Response[]; upload?: Response; register?: Response; user?: unknown };

function setup(r: R = {}, v = OK) {
  const lookups = r.lookup ?? [json(200, [])];
  const stages = r.stage ?? [];
  const calls: { url: string; init: RequestInit }[] = [], ups: string[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (init.body instanceof Blob) ups.push(sha(new Uint8Array(await init.body.arrayBuffer())));
    if (url.includes('/studio_briefs')) return stages.shift() ?? live();
    if (url.includes('/content_assets')) return lookups.shift() ?? json(200, []);
    if (url.includes('/storage/')) return r.upload ?? json(200);
    return r.register ?? json(200, { asset_id: AID });
  }) as typeof fetch;
  const verify = vi.fn(async (): Promise<VerifyResult> => v);
  const resolveUser = vi.fn(async () => ('user' in r ? r.user : { userId: UID, role: 'editor' }) as never);
  const deps: IngestDeps = { fetchFn, supabaseUrl: 'https://x.supabase.co/', anonKey: 'anon', userToken: 'jwt', resolveUser, verify };
  return { deps, calls, ups, verify, resolveUser, run: (p = {}) => ingestVerifiedPng(deps, { ...input, ...p } as never) };
}

describe('assetIngest 코어', () => {
  it('토큰→사용자→단계→업로드→등록→같은 사용자 검증→최종 단계, 사용자 토큰만', async () => {
    const path = ingestPath(CID, SHA);
    const s = setup();
    expect(await s.run()).toEqual({ ok: true, asset_id: AID, storage_path: path, sha256: SHA, width: 8, height: 8, reused: false });
    const st = `/rest/v1/studio_briefs?select=stage&content_id=eq.${CID}`;
    expect(s.calls.map((c) => c.url.slice(21))).toEqual([st, expect.stringContaining('&storage_path='),
      `/storage/v1/object/content-studio/${path}`, '/rest/v1/rpc/studio_register_asset', st]);
    for (const c of s.calls) expect(c.init.headers).toMatchObject({ authorization: 'Bearer jwt', apikey: 'anon' });
    expect(s.calls[2].init.headers).toMatchObject({ 'x-upsert': 'false' });
    expect(JSON.parse(String(s.calls[3].init.body))).toMatchObject({ p_sensitivity: 'none', p_sha256: SHA });
    expect(s.verify).toHaveBeenCalledWith(AID, UID);
  });

  it('첫 await 전 스냅샷: 인증 대기 중 바이트·contentId·source·토큰 변경 무시', async () => {
    const s = setup();
    const inp = { ...input, bytes: png() };
    s.resolveUser.mockImplementationOnce(async () => {
      inp.bytes.fill(0);
      Object.assign(inp, { contentId: AID, source: 'evil' });
      s.deps.userToken = 'other';
      return { userId: UID, role: 'admin' } as never;
    });
    expect(await ingestVerifiedPng(s.deps, inp)).toMatchObject({ ok: true, storage_path: ingestPath(CID, SHA) });
    expect(s.ups).toEqual([SHA]);
    expect(s.resolveUser).toHaveBeenCalledWith('jwt');
    for (const c of s.calls) expect([c.init.headers, c.url.includes(AID)]).toMatchObject([{ authorization: 'Bearer jwt' }, false]);
    expect(String(s.calls[3].init.body)).toMatch(new RegExp(`"p_content_id":"${CID}".*"ingest-fixture-`));
  });

  it('CRC·청크 손상 PNG 거부', () => {
    for (const i of [20, 29, 40, 64]) { const c = png(); c[i] ^= 1; expect(readPngSize(c)).toBeNull(); }
    expect(readPngSize(png().slice(0, -1))).toBeNull();
  });

  const u = (role: unknown, userId = UID) => ({ user: { userId, role } });
  it.each([
    [{ nonPatient: false }, 'NON_PATIENT_REQUIRED'], [{ sha256: 'f'.repeat(64) }, 'SHA256_MISMATCH'], [{ role: 'x' }, 'ROLE_NOT_ALLOWED'],
    [{ bytes: new Uint8Array([0xff, 0xd8, 0xff]) }, 'NOT_PNG'], [{ user: null }, 'FORBIDDEN'], [u('viewer'), 'FORBIDDEN'],
    [u('owner', 'x'), 'FORBIDDEN'], [{ user: 'unreachable' }, 'AUTH_UNREACHABLE'], [u('toString'), 'FORBIDDEN'],
    [u('superadmin'), 'FORBIDDEN'], [u(99), 'FORBIDDEN'],
  ])('입력·알 수 없는 역할 거부 %o → HTTP·검증 없음', async (p, error) => {
    const s = setup(p as R);
    expect(await s.run(p)).toEqual({ ok: false, stage: 'user' in p ? 'auth' : 'input', error });
    expect(s.calls).toHaveLength(0);
  });

  const DUP = { statusCode: '409', error: 'Duplicate' };
  it.each<R>([{ upload: json(400, DUP) }, { lookup: [row('server_verified')] },
    { lookup: [json(200, []), row('client_declared')], register: json(409, { code: '23505' }) }])('재사용 %# 도 같은 사용자로 재검증', async (r) => {
    const s = setup(r);
    expect(await s.run()).toMatchObject({ ok: true, asset_id: AID, reused: true });
    expect(s.verify).toHaveBeenCalledWith(AID, UID);
    if (r.lookup?.length === 1) expect(s.calls).toHaveLength(3); // 기존 행: 업로드·등록 없음, 최종 단계 재조회
  });

  const RV = () => [row('server_verified')];
  const st = (stage: string) => json(200, [{ stage }]);
  it.each<[R, string, string?, VerifyResult?]>([
    [{ stage: [json(200, [])], lookup: RV() }, 'CONTENT_NOT_FOUND', 'lookup'], [{ stage: [json(401)], lookup: RV() }, 'FORBIDDEN', 'lookup'],
    [{ stage: [st('approved')], lookup: RV() }, 'CONTENT_CLOSED', 'lookup'], [{ stage: [live(), st('cancelled')], lookup: RV() }, 'CONTENT_CLOSED'],
    [{ stage: [live(), st('withdrawn')] }, 'CONTENT_CLOSED'], [{ stage: [live(), json(500)] }, 'HTTP_500'],
    [{ lookup: [json(200, []), json(500)], register: json(409, { code: '23505' }) }, 'REGISTER_RACE_LOOKUP_FAILED', 'register'],
    [{ register: json(400, { code: '22023' }) }, 'DB_22023', 'register'], [{ register: json(403, { code: '23505' }) }, 'FORBIDDEN', 'register'],
    [{ upload: json(401, DUP) }, 'FORBIDDEN', 'upload'], [{ upload: json(403, DUP) }, 'FORBIDDEN', 'upload'], // 중복 표식보다 권한 오류 먼저 [{ lookup: RV() }, 'OBJECT_CHANGED', 'verify', { ok: false, error: 'OBJECT_CHANGED' }],
    [{}, 'SERVER_MISMATCH', 'verify', { ...OK, sha256_source: 'mismatch' }], [{}, 'SERVER_MISMATCH', 'verify', { ...OK, asset_id: CID }],
    [{ lookup: [row('mismatch')] }, 'SERVER_MISMATCH'], [{ lookup: [row('client_declared', { sha256: 'a'.repeat(64) })] }, 'PATH_SHA_CONFLICT', 'register'],
  ])('종료(최초·재사용 중)·경합·실패 차단 %# → 성공 아님', async (r, error, stage = 'verify', v = OK) => {
    const s = setup(r, v);
    expect(await s.run()).toMatchObject({ ok: false, stage, error });
    if (stage === 'lookup') expect(s.verify).not.toHaveBeenCalled();
  });

  it('잘못된 기존 행은 검증기에 안 넘김', async () => {
    for (const x of [{ id: 'x' }, { content_id: AID }, { sha256: null }, { sha256_source: 'other' }]) {
      const s = setup({ lookup: [row('server_verified', x)] });
      expect([await s.run(), s.verify.mock.calls]).toEqual([{ ok: false, stage: 'lookup', error: 'LOOKUP_FAILED' }, []]);
    }
  });

  it('검증 예외·네트워크 단절 차단', async () => {
    const s = setup();
    s.verify.mockRejectedValueOnce(new Error('x'));
    expect(await s.run()).toMatchObject({ ok: false, error: 'VERIFY_FAILED' });
    s.deps.fetchFn = (async () => { throw new Error('down'); }) as typeof fetch;
    expect(await s.run()).toEqual({ ok: false, stage: 'lookup', error: 'LOOKUP_FAILED' });
  });
});
