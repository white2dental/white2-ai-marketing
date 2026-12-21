// 서버 자산 적재 — **모의 HTTP**(실제 Storage·DB 아님), 이미지는 코드로 만든 가상 PNG
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { ingestPath, ingestVerifiedPng, readPngSize, type IngestDeps } from '../netlify/lib/studio/assetIngest';
import type { VerifyResult } from '../netlify/lib/studio/assetVerify';

function chunk(type: string, data: Buffer): Buffer {
  const td = Buffer.concat([Buffer.from(type), data]);
  let c = ~0;
  for (const x of td) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
  const head = Buffer.alloc(4); head.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(~c >>> 0);
  return Buffer.concat([head, td, crc]);
}
function png(w: number, h: number): Uint8Array {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return new Uint8Array(Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.alloc(h * (1 + w * 3)))), chunk('IEND', Buffer.alloc(0))]));
}
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const CID = '11111111-2222-4333-8444-555555555555';
const AID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const PNG = png(2, 3);
const input = { contentId: CID, bytes: PNG, sha256: sha(PNG), source: 'fixture', nonPatient: true as const };
const json = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s });
const row = (src: string, h = input.sha256) => json(200, [{ id: AID, sha256: h, sha256_source: src }]);
const OK: VerifyResult = { ok: true, asset_id: AID, sha256_source: 'server_verified', detected_mime: 'image/png' };

function setup(r: { lookup?: Response[]; upload?: Response; register?: Response } = {}, v: VerifyResult = OK) {
  const lookups = r.lookup ?? [json(200, [])];
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (url.includes('/rest/v1/content_assets')) return lookups.shift() ?? json(200, []);
    if (url.includes('/storage/v1/object/')) return r.upload ?? json(200, {});
    return r.register ?? json(200, { asset_id: AID });
  }) as unknown as typeof fetch;
  const verify = vi.fn(async () => v);
  const deps: IngestDeps = { fetchFn, supabaseUrl: 'https://x.supabase.co/', anonKey: 'anon-public', userToken: 'user-jwt', verify };
  return { deps, calls, verify };
}

describe('assetIngest (모의 HTTP)', () => {
  it('PNG 구조 검사·결정적 경로가 Storage/DB 정책 형식과 일치', () => {
    expect(readPngSize(PNG)).toEqual({ width: 2, height: 3 });
    expect(readPngSize(PNG.slice(0, -1))).toBeNull();
    const p = ingestPath(CID, input.sha256);
    expect(p).not.toBe(ingestPath(CID, sha(png(1, 1))));
    expect(p).toMatch(new RegExp(`^${CID}/[0-9a-f-]{36}\\.png$`));
  });

  it('업로드→등록→서버 검증, 사용자 토큰만·덮어쓰기 금지', async () => {
    const { deps, calls, verify } = setup();
    const path = ingestPath(CID, input.sha256);
    expect(await ingestVerifiedPng(deps, input)).toEqual({ ok: true, asset_id: AID, storage_path: path, sha256: input.sha256, width: 2, height: 3, reused: false });
    expect(calls.map((c) => c.url.slice(21))).toEqual([expect.stringContaining('/rest/v1/content_assets?'),
      `/storage/v1/object/content-studio/${path}`, '/rest/v1/rpc/studio_register_asset']);
    for (const c of calls) expect(c.init.headers).toMatchObject({ authorization: 'Bearer user-jwt', apikey: 'anon-public' });
    expect(calls[1].init.headers).toMatchObject({ 'x-upsert': 'false' });
    expect(JSON.parse(String(calls[2].init.body))).toMatchObject({ p_content_id: CID, p_mime: 'image/png', p_size: PNG.length,
      p_role: 'other', p_sensitivity: 'none', p_sha256: input.sha256 });
    expect(verify).toHaveBeenCalledWith(AID);
  });

  it.each([
    [{ nonPatient: false }, 'NON_PATIENT_REQUIRED'],
    [{ sha256: 'f'.repeat(64) }, 'SHA256_MISMATCH'],
    [{ role: 'clinical_photo' }, 'ROLE_NOT_ALLOWED'],
    [{ bytes: new Uint8Array(15 * 1024 * 1024 + 1) }, 'TOO_LARGE'],
    [{ bytes: new Uint8Array([0xff, 0xd8, 0xff, 0]) }, 'NOT_PNG'],
  ])('입력 거부 %o → %s, 호출 없음', async (patch, err) => {
    const { deps, calls } = setup();
    expect(await ingestVerifiedPng(deps, { ...input, ...patch } as never)).toEqual({ ok: false, stage: 'input', error: err });
    expect(calls).toHaveLength(0);
  });

  it('Storage 정책 403 → FORBIDDEN, 등록·검증 없음', async () => {
    const { deps, verify } = setup({ upload: json(403, {}) });
    expect(await ingestVerifiedPng(deps, input)).toEqual({ ok: false, stage: 'upload', error: 'FORBIDDEN' });
    expect(verify).not.toHaveBeenCalled();
  });

  it('재시도: 객체만 있음(409)·동시 등록(23505)·기존 자산 → 같은 자산 재사용', async () => {
    expect(await ingestVerifiedPng(setup({ upload: json(400, { statusCode: '409', error: 'Duplicate' }) }).deps, input))
      .toMatchObject({ ok: true, asset_id: AID, reused: true });
    expect(await ingestVerifiedPng(setup({ lookup: [json(200, []), row('client_declared')], register: json(409, { code: '23505' }) }).deps, input))
      .toMatchObject({ ok: true, asset_id: AID });
    const done = setup({ lookup: [row('server_verified')] });
    expect(await ingestVerifiedPng(done.deps, input)).toMatchObject({ ok: true, reused: true });
    expect(done.calls).toHaveLength(1);
    expect(done.verify).not.toHaveBeenCalled();
    const pending = setup({ lookup: [row('client_declared')] });
    expect(await ingestVerifiedPng(pending.deps, input)).toMatchObject({ ok: true, reused: true });
    expect(pending.verify).toHaveBeenCalledOnce();
  });

  it('등록 거부·검증 실패·지문 충돌 → 실패(발행 게이트 계속 차단)', async () => {
    const closed = setup({ register: json(400, { code: '22023' }) });
    expect(await ingestVerifiedPng(closed.deps, input)).toEqual({ ok: false, stage: 'register', error: 'DB_22023' });
    expect(closed.verify).not.toHaveBeenCalled();
    expect(await ingestVerifiedPng(setup({}, { ...OK, sha256_source: 'mismatch' }).deps, input))
      .toEqual({ ok: false, stage: 'verify', error: 'SERVER_MISMATCH', asset_id: AID });
    expect(await ingestVerifiedPng(setup({}, { ok: false, error: 'OBJECT_CHANGED' }).deps, input))
      .toMatchObject({ ok: false, stage: 'verify', error: 'OBJECT_CHANGED' });
    expect(await ingestVerifiedPng(setup({ lookup: [row('client_declared', 'a'.repeat(64))] }).deps, input))
      .toMatchObject({ ok: false, error: 'PATH_SHA_CONFLICT' });
  });

  it('네트워크 단절 → 실패 코드, 모듈은 서비스 키·환경변수 미사용', async () => {
    const { deps } = setup();
    deps.fetchFn = vi.fn(async () => { throw new Error('down'); }) as unknown as typeof fetch;
    expect(await ingestVerifiedPng(deps, input)).toEqual({ ok: false, stage: 'lookup', error: 'LOOKUP_FAILED' });
    expect(readFileSync('netlify/lib/studio/assetIngest.ts', 'utf8')).not.toMatch(/process\.env|SERVICE_ROLE|serviceKey/);
  });
});
