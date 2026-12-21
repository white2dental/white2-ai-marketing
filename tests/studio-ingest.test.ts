// 적재 코어 — 모의 HTTP·인증·검증기. 픽스처: 코드로 만든 비환자 8×8 RGB PNG(유효 CRC·행 필터 0)
import { createHash } from 'node:crypto';
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { ingestPath, ingestVerifiedPng, readPngSize, type IngestDeps } from '../netlify/lib/studio/assetIngest';
import type { VerifyResult } from '../netlify/lib/studio/assetVerify';

const B = (x: string | number[]) => Buffer.from(x as never), u32 = (n: number) => B([n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255]);
const ch = (t: string, d: Buffer) => Buffer.concat([u32(d.length), B(t), d, u32(crc32(Buffer.concat([B(t), d])))]);
const PIX = Array(8).fill([0, ...Array(24).fill(90)]).flat(); // 8행 × (필터 0 + RGB 8픽셀)
const png = () => new Uint8Array(Buffer.concat([B([0x89, 80, 78, 71, 13, 10, 26, 10]), ch('IHDR', B([0, 0, 0, 8, 0, 0, 0, 8, 8, 2, 0, 0, 0])),
  ch('IDAT', deflateSync(B(PIX))), ch('IEND', B([]))]));
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const CID = '11111111-2222-4333-8444-555555555555', AID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', UID = '00000000-0000-4000-8000-000000000004';
const SHA = sha(png()), SV = 'server_verified', F = 'FORBIDDEN', CC = 'CONTENT_CLOSED', DUP = { statusCode: '409' }, D23 = { code: '23505' };
const input = { contentId: CID, bytes: png(), sha256: SHA, source: 'fixture', nonPatient: true as const };
const json = (s: number, b: unknown = {}) => new Response(JSON.stringify(b), { status: s });
const rec = (x = {}) => ({ id: AID, content_id: CID, sha256: SHA, sha256_source: SV, ...x });
const row = (src = SV, x = {}) => json(200, [rec({ sha256_source: src, ...x })]);
const st = (stage: string) => json(200, [{ stage }]), live = () => st('production');
const OK: VerifyResult = { ok: true, asset_id: AID, sha256_source: SV, detected_mime: 'image/png' };
type R = { stage?: Response[]; lookup?: Response[]; upload?: Response; register?: Response; user?: unknown };

function setup(r: R = {}, v = OK) {
  const lookups = r.lookup ?? [], stages = r.stage ?? [], calls: { url: string; init: RequestInit }[] = [], ups: string[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (init.body instanceof Blob) ups.push(sha(new Uint8Array(await init.body.arrayBuffer())));
    if (url.includes('/studio_briefs')) return stages.shift() ?? live();
    if (url.includes('/content_assets')) return lookups.shift() ?? json(200, []);
    return url.includes('/storage/') ? r.upload ?? json(200) : r.register ?? json(200, { asset_id: AID });
  }) as typeof fetch;
  const verify = vi.fn(async (): Promise<VerifyResult> => v);
  const resolveUser = vi.fn(async () => ('user' in r ? r.user : { userId: UID, role: 'editor' }) as never);
  const deps: IngestDeps = { fetchFn, supabaseUrl: 'https://x.supabase.co/', anonKey: 'anon', userToken: 'jwt', resolveUser, verify };
  const kinds = () => calls.map((c) => c.url.match(/briefs|assets\?|storage|rpc/)?.[0]);
  return { deps, calls, ups, verify, resolveUser, kinds, run: (p = {}) => ingestVerifiedPng(deps, { ...input, ...p } as never) };
}

describe('assetIngest 코어', () => {
  it('정상 순서·사용자 토큰만', async () => {
    const path = ingestPath(CID, SHA), s = setup(), q = `/rest/v1/studio_briefs?select=stage&content_id=eq.${CID}`;
    expect(await s.run()).toEqual({ ok: true, asset_id: AID, storage_path: path, sha256: SHA, width: 8, height: 8, reused: false });
    expect(s.calls.map((c) => c.url.slice(21))).toEqual([q, expect.stringContaining('&storage_path='),
      `/storage/v1/object/content-studio/${path}`, '/rest/v1/rpc/studio_register_asset', q]);
    for (const c of s.calls) expect(c.init.headers).toMatchObject({ authorization: 'Bearer jwt', apikey: 'anon' });
    expect(s.calls[2].init.headers).toMatchObject({ 'x-upsert': 'false' });
    expect(JSON.parse(String(s.calls[3].init.body))).toMatchObject({ p_sensitivity: 'none', p_sha256: SHA });
    expect(s.verify.mock.calls).toEqual([[AID, UID]]);
  });

  it('첫 await 전 스냅샷: 대기 중 입력·토큰 변경 무시', async () => {
    const s = setup(), inp = { ...input, bytes: png() };
    s.resolveUser.mockImplementationOnce(async () => {
      inp.bytes.fill(0);
      Object.assign(inp, { contentId: AID, source: 'evil' });
      s.deps.userToken = 'other';
      return { userId: UID, role: 'admin' } as never;
    });
    expect(await ingestVerifiedPng(s.deps, inp)).toMatchObject({ ok: true, storage_path: ingestPath(CID, SHA) });
    expect([s.ups, s.resolveUser.mock.calls, String(s.calls[3].init.body)]).toEqual([[SHA], [['jwt']], expect.stringMatching(`"${CID}".*"ingest-fixture-`)]);
    for (const c of s.calls) expect([c.init.headers, c.url.includes(AID)]).toMatchObject([{ authorization: 'Bearer jwt' }, false]);
  });

  it('픽스처 디코딩: 8비트 RGB, IDAT 해제 = 8행 × (필터 0 + 24바이트)', () => {
    const b = Buffer.from(png()), idat = b.subarray(41, -16);
    expect([b.toString('latin1', 37, 41), [...b.subarray(24, 29)], b.readUInt32BE(33)]).toEqual(['IDAT', [8, 2, 0, 0, 0], idat.length]);
    expect([...inflateSync(idat)]).toEqual(PIX);
  });

  it('CRC·청크 손상 PNG 거부', () => {
    for (const i of [20, 29, 40, 64]) { const c = png(); c[i] ^= 1; expect(readPngSize(c)).toBeNull(); }
    expect(readPngSize(png().slice(0, -1))).toBeNull();
  });

  const u = (role: unknown, userId = UID) => ({ user: { userId, role } });
  it.each([
    [{ nonPatient: false }, 'NON_PATIENT_REQUIRED'], [{ sha256: 'f'.repeat(64) }, 'SHA256_MISMATCH'], [{ role: 'x' }, 'ROLE_NOT_ALLOWED'],
    [{ bytes: B([0xff, 0xd8, 0xff]) }, 'NOT_PNG'], [{ user: null }, F], [u('viewer'), F], [u('owner', 'x'), F],
    [{ user: 'unreachable' }, 'AUTH_UNREACHABLE'], [u('toString'), F], [u('superadmin'), F], [u(99), F],
  ])('입력·역할 거부 %o → HTTP 0회', async (p, error) => {
    const s = setup(p as R);
    expect([await s.run(p), s.calls]).toEqual([{ ok: false, stage: 'user' in p ? 'auth' : 'input', error }, []]);
  });

  // 재사용: 같은 사용자 재검증 1회, 기존 행은 업로드·등록 0회, 최종 단계 조회가 결과 결정
  const OKR = { ok: true, reused: true }, S = 'storage', P = 'rpc', A = 'assets?';
  it.each<[R, object, string[]]>([
    [{ upload: json(400, DUP) }, OKR, ['briefs', A, S, P, 'briefs']],
    [{ lookup: [json(200, []), row('client_declared')], register: json(409, D23) }, OKR, ['briefs', A, S, P, A, 'briefs']],
    [{ lookup: [row()] }, OKR, ['briefs', A, 'briefs']], [{ stage: [live(), st('rejected')], lookup: [row()] }, { stage: 'verify', error: CC }, ['briefs', A, 'briefs']],
  ])('재사용 %#', async (r, out, kinds) => {
    const s = setup(r);
    expect([await s.run(), s.kinds(), s.ups.length, s.verify.mock.calls]).toMatchObject([out, kinds, +kinds.includes(S), [[AID, UID]]]);
  });

  // DB 열린 단계만 통과. 없음·잘못된 행·모르는 단계·종료 구분, 쓰기·검증 0회
  const I = 'STAGE_ROW_INVALID', NA = 'STAGE_NOT_ALLOWED';
  it.each<[unknown, string | null]>([
    ...['brief', 'plan', 'copy_concept', 'production', 'review', 'revision'].map((stage) => [[{ stage }], null] as [unknown, null]),
    [[], 'CONTENT_NOT_FOUND'], [[null], I], [[{}], I], [[{ stage: null }], I], [[{ stage: 5 }], I], [[[]], I], ['x', I], [null, I],
    [[{ stage: 'review' }, { stage: 'review' }], I], [[{ stage: 'archived' }], NA], [[{ stage: 'REVIEW' }], NA], [[{ stage: 'approved' }], CC],
  ])('단계 행 %j → %s', async (rows, error) => {
    const s = setup({ stage: [json(200, rows), json(200, rows)] });
    if (!error) return void expect(await s.run()).toMatchObject({ ok: true });
    expect([await s.run(), s.kinds(), s.verify.mock.calls]).toEqual([{ ok: false, stage: 'lookup', error }, ['briefs'], []]);
  });

  it.each<[R, string, string?, VerifyResult?]>([
    [{ stage: [json(401)], lookup: [row()] }, F, 'lookup'], [{ stage: [live(), st('withdrawn')] }, CC], [{ stage: [live(), json(500)] }, 'HTTP_500'],
    [{ lookup: [json(200, []), json(500)], register: json(409, D23) }, 'REGISTER_RACE_LOOKUP_FAILED', 'register'],
    [{ register: json(400, { code: '22023' }) }, 'DB_22023', 'register'], [{ register: json(403, D23) }, F, 'register'],
    [{ upload: json(401, DUP) }, F, 'upload'], [{ upload: json(403, DUP) }, F, 'upload'], // 중복 표식보다 권한 오류 먼저
    [{ lookup: [row()] }, 'OBJECT_CHANGED', 'verify', { ok: false, error: 'OBJECT_CHANGED' }],
    [{}, 'SERVER_MISMATCH', 'verify', { ...OK, sha256_source: 'mismatch' }], [{}, 'SERVER_MISMATCH', 'verify', { ...OK, asset_id: CID }],
    [{ lookup: [row('mismatch')] }, 'SERVER_MISMATCH'], [{ lookup: [row('client_declared', { sha256: 'a'.repeat(64) })] }, 'PATH_SHA_CONFLICT', 'register'],
  ])('차단 %#', async (r, error, stage = 'verify', v = OK) => {
    const s = setup(r, v);
    expect(await s.run()).toMatchObject({ ok: false, stage, error });
    if (stage === 'lookup') expect(s.verify).not.toHaveBeenCalled();
  });

  it('잘못된 기존 행([null] 등)은 없음과 구분, 쓰기·검증 0회', async () => {
    for (const rows of [[null], [[]], 'x', [rec(), rec()], ...[{ id: 'x' }, { content_id: AID }, { sha256: null }, { sha256_source: 'o' }].map((x) => [rec(x)])]) {
      const s = setup({ lookup: [json(200, rows)] });
      expect([await s.run(), s.kinds(), s.verify.mock.calls]).toEqual([{ ok: false, stage: 'lookup', error: 'LOOKUP_FAILED' }, ['briefs', A], []]);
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
