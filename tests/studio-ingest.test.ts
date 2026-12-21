// 비환자 합성 8×8 RGB PNG
import { createHash } from 'node:crypto';
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { ingestPath, ingestVerifiedPng as ingest, readPngSize, type IngestDeps } from '../netlify/lib/studio/assetIngest';
import type { VerifyResult } from '../netlify/lib/studio/assetVerify';

const B = (x: string | number[]) => Buffer.from(x as never), u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const ch = (t: string, d: Buffer) => Buffer.concat([u32(d.length), B(t), d, u32(crc32(Buffer.concat([B(t), d])))]);
const PIX = Array(8).fill([0, ...Array(24).fill(90)]).flat(); // 행: 필터 0 + RGB×8
const png = () => new Uint8Array(Buffer.concat([B([137, 80, 78, 71, 13, 10, 26, 10]), ch('IHDR', B([0, 0, 0, 8, 0, 0, 0, 8, 8, 2, 0, 0, 0])),
  ch('IDAT', deflateSync(B(PIX))), ch('IEND', B([]))]));
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const id = (d: string) => `${d.repeat(8)}-${d.repeat(4)}-4${d.repeat(3)}-8${d.repeat(3)}-${d.repeat(12)}`, CID = id('1'), AID = id('a'), UID = id('0');
const H = 'https://x', SHA = sha(png()), F = 'FORBIDDEN', CC = 'CONTENT_CLOSED', D23 = { code: '23505' }, DUP = { statusCode: '409' };
const input = { contentId: CID, bytes: png(), sha256: SHA, nonPatient: true as const };
const json = (s: number, b: unknown = {}) => new Response(JSON.stringify(b), { status: s });
const rec = (x = {}) => ({ id: AID, content_id: CID, sha256: SHA, sha256_source: 'server_verified', ...x });
const row = (x = {}) => json(200, [rec(x)]), st = (stage: string) => json(200, [{ stage }]);
const OK: VerifyResult = { ok: true, asset_id: AID, sha256_source: 'server_verified', detected_mime: 'image/png' };
type R = { stage?: Response[]; lookup?: Response[]; upload?: Response; register?: Response; user?: unknown };

function setup(r: R = {}, v = OK) {
  const calls: [string, RequestInit][] = [], ups: string[] = [];
  const fetchFn = (async (x: string, init: RequestInit) => {
    calls.push([x, init]);
    if (init.body instanceof Blob) ups.push(sha(new Uint8Array(await init.body.arrayBuffer())));
    if (x.includes('briefs')) return r.stage?.shift() ?? st('production');
    if (x.includes('assets')) return r.lookup?.shift() ?? json(200, []);
    return x.includes('storage') ? r.upload ?? json(200) : r.register ?? json(200, { asset_id: AID });
  }) as typeof fetch;
  const verify = vi.fn(async (): Promise<VerifyResult> => v);
  const resolveUser = vi.fn(async () => ('user' in r ? r.user : { userId: UID, role: 'editor' }) as never);
  const deps: IngestDeps = { fetchFn, supabaseUrl: H, anonKey: 'anon', userToken: 'jwt', resolveUser, verify };
  const run = async (p = {}) => [await ingest(deps, { ...input, ...p } as never), calls.map(([x]) => x.match(/briefs|assets|storage|rpc/)?.[0]).join(), verify.mock.calls];
  return { deps, calls, ups, verify, resolveUser, run };
}

it('정상·토큰·스냅샷', async () => {
  const path = ingestPath(CID, SHA), s = setup(), q = `${H}/rest/v1/studio_briefs?select=stage&content_id=eq.${CID}`, inp = { ...input, bytes: png() };
  s.resolveUser.mockImplementationOnce(async () => {
    inp.bytes.fill(0);
    inp.contentId = AID;
    Object.assign(s.deps, { userToken: 'x', supabaseUrl: 'x' });
    return { userId: UID, role: 'admin' } as never;
  });
  expect(await ingest(s.deps, inp)).toEqual({ ok: true, asset_id: AID, storage_path: path, sha256: SHA, width: 8, height: 8, reused: false });
  expect([s.calls[0][0], s.calls[2][0], s.calls[4][0]]).toEqual([q, `${H}/storage/v1/object/content-studio/${path}`, q]);
  for (const [, i] of s.calls) expect(i.headers).toMatchObject({ authorization: 'Bearer jwt', apikey: 'anon' });
  expect([s.calls[2][1].headers, JSON.parse(String(s.calls[3][1].body)), s.verify.mock.calls, s.ups, s.resolveUser.mock.calls])
    .toMatchObject([{ 'x-upsert': 'false' }, { p_content_id: CID, p_sensitivity: 'none', p_sha256: SHA }, [[AID, UID]], [SHA], [['jwt']]]);
});

it('픽스처 디코딩·CRC 손상 거부', () => {
  const b = Buffer.from(png()), idat = b.subarray(41, -16);
  expect([b.toString('latin1', 37, 41), [...b.subarray(24, 29)], b.readUInt32BE(33)]).toEqual(['IDAT', [8, 2, 0, 0, 0], idat.length]);
  expect([...inflateSync(idat)]).toEqual(PIX);
  for (const i of [20, 29, 40, 64, -1]) expect(readPngSize(i < 0 ? png().slice(0, -1) : png().map((x, j) => (j === i ? x ^ 1 : x)))).toBeNull();
});

const u = (role: unknown, userId = UID) => ({ user: { userId, role } });
it.each([
  [{ nonPatient: false }, 'NON_PATIENT_REQUIRED'], [{ sha256: 'f'.repeat(64) }, 'SHA256_MISMATCH'], [{ role: 'x' }, 'ROLE_NOT_ALLOWED'],
  [{ bytes: B([255, 216, 255]) }, 'NOT_PNG'], [{ user: null }, F], [u('viewer'), F], [u('owner', 'x'), F],
  [{ user: 'unreachable' }, 'AUTH_UNREACHABLE'], [u('toString'), F],
])('거부 %o → HTTP 0회', async (p, error) => {
  expect(await setup(p as R).run(p)).toEqual([{ ok: false, stage: 'user' in p ? 'auth' : 'input', error }, '', []]);
});

const RU = { ok: true, reused: true }, W = 'briefs,assets,storage,rpc,briefs';
it.each<[R, object, string]>([
  [{ upload: json(400, DUP) }, RU, W], [{ upload: json(409) }, RU, W],
  [{ lookup: [json(200, []), row()], register: json(409, D23) }, RU, 'briefs,assets,storage,rpc,assets,briefs'], [{ lookup: [row()] }, RU, 'briefs,assets,briefs'],
])('재사용 %#: 재검증 1회', async (r, out, kinds) => {
  const s = setup(r);
  expect([...(await s.run()), s.ups.length]).toMatchObject([out, kinds, [[AID, UID]], +kinds.includes('storage')]);
});

it('검증 보류 중 재조회 0회', async () => {
  const s = setup({ stage: [st('review'), st('rejected')], lookup: [row()] });
  let done = (v: VerifyResult): void => void v;
  s.verify.mockImplementationOnce(() => new Promise((r) => { done = r; }));
  const p = s.run();
  await new Promise((r) => setTimeout(r, 20));
  expect([s.verify.mock.calls.length, s.calls.length]).toEqual([1, 2]);
  done(OK);
  expect(await p).toEqual([{ ok: false, stage: 'verify', error: CC }, 'briefs,assets,briefs', [[AID, UID]]]);
});

const I = 'STAGE_ROW_INVALID', NA = 'STAGE_NOT_ALLOWED', ST = (e: string) => (s: string): [unknown, string] => [[{ stage: s }], e];
it.each<[unknown, string]>([
  ...'brief plan copy_concept production review revision'.split(' ').map(ST('')), ...'approved rejected cancelled withdrawn'.split(' ').map(ST(CC)),
  [[], 'CONTENT_NOT_FOUND'], [[null], I], [[{}], I], [[{ stage: null }], I], ['x', I], [null, I],
  [[{ stage: 'review' }, { stage: 'review' }], I], [[{ stage: 'archived' }], NA], [[{ stage: 'REVIEW' }], NA],
])('단계 %j → %s', async (rows, error) => {
  const [res, kinds, vc] = await setup({ stage: [json(200, rows), json(200, rows)] }).run();
  expect(error ? [res, kinds, vc] : res).toMatchObject(error ? [{ ok: false, stage: 'lookup', error }, 'briefs', []] : { ok: true });
});

it.each<[R, string, string?, VerifyResult?]>([
  [{ stage: [json(401)], lookup: [row()] }, F, 'lookup'],
  [{ lookup: [json(200, []), json(500)], register: json(409, D23) }, 'REGISTER_RACE_LOOKUP_FAILED', 'register'],
  [{ register: json(400, { code: '22023' }) }, 'DB_22023', 'register'],
  [{ register: json(403, D23) }, F, 'register'], [{ upload: json(401, DUP) }, F, 'upload'], [{ upload: json(403, DUP) }, F, 'upload'],
  [{ lookup: [row()] }, 'OBJECT_CHANGED', 'verify', { ok: false, error: 'OBJECT_CHANGED' }],
  [{}, 'SERVER_MISMATCH', 'verify', { ...OK, sha256_source: 'mismatch' }], [{}, 'SERVER_MISMATCH', 'verify', { ...OK, asset_id: CID }],
  [{ lookup: [row({ sha256_source: 'mismatch' })] }, 'SERVER_MISMATCH'], [{ lookup: [row({ sha256: 'a'.repeat(64) })] }, 'PATH_SHA_CONFLICT', 'register'],
])('차단 %#', async (r, error, stage = 'verify', v = OK) => {
  const [res, , vc] = await setup(r, v).run();
  expect([res, stage === 'lookup' && vc]).toMatchObject([{ ok: false, stage, error }, stage === 'lookup' && []]);
});

it('잘못된 기존 행 쓰기·검증 0회, 예외·단절', async () => {
  const LF = { ok: false, stage: 'lookup', error: 'LOOKUP_FAILED' };
  for (const rows of [[null], 'x', [rec(), rec()], ...[{ id: 'x' }, { content_id: AID }, { sha256: 1 }, { sha256_source: 'o' }].map((x) => [rec(x)])])
    expect(await setup({ lookup: [json(200, rows)] }).run()).toEqual([LF, 'briefs,assets', []]);
  const s = setup();
  s.verify.mockRejectedValueOnce(new Error('x'));
  expect((await s.run())[0]).toMatchObject({ ok: false, error: 'VERIFY_FAILED' });
  s.deps.fetchFn = (async () => { throw new Error('down'); }) as typeof fetch;
  expect(await ingest(s.deps, input)).toEqual(LF);
});
