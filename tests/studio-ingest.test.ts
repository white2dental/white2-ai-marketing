/**
 * 서버 자산 적재(assetIngest) 시험 — **모의 HTTP**(Storage·PostgREST·verify 는 vi.fn 응답).
 * 실제 Storage HTTP·DB 자산 검증은 이 시험 범위가 아니다(docs/HANDOFF.md 재현 절차 참고).
 * 이미지 바이트는 코드로 만든 1×1·2×3 가상 PNG(비환자·비식별)만 쓴다.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { ingestPath, ingestVerifiedPng, readPngSize, type IngestDeps } from '../netlify/lib/studio/assetIngest';
import type { VerifyResult } from '../netlify/lib/studio/assetVerify';

function crc32(b: Buffer): number {
  let c = ~0;
  for (const x of b) {
    c ^= x;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function fixturePng(w = 1, h = 1): Uint8Array {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8bit RGB
  const raw = Buffer.alloc(h * (1 + w * 3), 0xee);
  for (let y = 0; y < h; y++) raw[y * (1 + w * 3)] = 0;
  return new Uint8Array(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

const CID = '11111111-2222-4333-8444-555555555555';
const AID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const PNG = fixturePng(2, 3);
const input = { contentId: CID, bytes: PNG, sha256: sha(PNG), source: 'fixture', nonPatient: true as const };
const json = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json' } });

type Route = { lookup?: Response[]; upload?: Response; register?: Response };
function setup(route: Route, verified: VerifyResult = { ok: true, asset_id: AID, sha256_source: 'server_verified', detected_mime: 'image/png' }) {
  const lookups = [...(route.lookup ?? [json(200, [])])];
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (url.includes('/rest/v1/content_assets')) return lookups.shift() ?? json(200, []);
    if (url.includes('/storage/v1/object/')) return route.upload ?? json(200, { Key: 'k' });
    if (url.includes('/rpc/studio_register_asset')) return route.register ?? json(200, { asset_id: AID, sha256_source: 'client_declared' });
    throw new Error(`unexpected ${url}`);
  }) as unknown as typeof fetch;
  const verify = vi.fn(async () => verified);
  const deps: IngestDeps = { fetchFn, supabaseUrl: 'https://example.supabase.co/', anonKey: 'anon-public', userToken: 'user-jwt', verify };
  return { deps, calls, verify };
}

describe('readPngSize / ingestPath', () => {
  it('PNG 서명·IHDR·IEND 확인 후 크기 반환, 아니면 null', () => {
    expect(readPngSize(PNG)).toEqual({ width: 2, height: 3 });
    expect(readPngSize(PNG.slice(0, PNG.length - 1))).toBeNull();
    expect(readPngSize(new Uint8Array([0xff, 0xd8, 0xff, ...new Uint8Array(60)]))).toBeNull();
    expect(readPngSize(fixturePng(9000, 1))).toBeNull();
  });
  it('경로는 결정적이며 DB·Storage 정책 형식과 일치', () => {
    const p = ingestPath(CID, input.sha256);
    expect(p).toBe(ingestPath(CID, input.sha256));
    expect(p).not.toBe(ingestPath(CID, sha(fixturePng(1, 1))));
    expect(p).toMatch(new RegExp(`^${CID}/[0-9a-f-]{36}\\.png$`));
    expect(p).toMatch(/^[0-9a-f-]{36}\/[0-9a-f-]{36}\.(png|jpg|jpeg|webp)$/);
  });
});

describe('ingestVerifiedPng (모의 HTTP)', () => {
  it('업로드→등록→서버 검증 성공, 사용자 토큰만 사용·덮어쓰기 금지', async () => {
    const { deps, calls, verify } = setup({});
    const r = await ingestVerifiedPng(deps, input);
    expect(r).toEqual({ ok: true, asset_id: AID, storage_path: ingestPath(CID, input.sha256), sha256: input.sha256, width: 2, height: 3, reused: false });
    expect(calls.map((c) => c.url.replace('https://example.supabase.co', ''))).toEqual([
      expect.stringContaining('/rest/v1/content_assets?'),
      `/storage/v1/object/content-studio/${ingestPath(CID, input.sha256)}`,
      '/rest/v1/rpc/studio_register_asset',
    ]);
    for (const c of calls) {
      const h = c.init.headers as Record<string, string>;
      expect(h.authorization).toBe('Bearer user-jwt');
      expect(h.apikey).toBe('anon-public');
    }
    expect((calls[1].init.headers as Record<string, string>)['x-upsert']).toBe('false');
    const body = JSON.parse(String(calls[2].init.body));
    expect(body).toMatchObject({ p_content_id: CID, p_mime: 'image/png', p_size: PNG.length, p_width: 2, p_height: 3,
      p_role: 'other', p_sensitivity: 'none', p_sha256: input.sha256, p_locked: false });
    expect(verify).toHaveBeenCalledWith(AID);
  });

  it.each([
    [{ nonPatient: false }, 'NON_PATIENT_REQUIRED'],
    [{ contentId: 'x' }, 'INVALID_CONTENT_ID'],
    [{ sha256: 'f'.repeat(64) }, 'SHA256_MISMATCH'],
    [{ role: 'clinical_photo' }, 'ROLE_NOT_ALLOWED'],
    [{ source: 'Patient Name' }, 'INVALID_SOURCE'],
    [{ bytes: new Uint8Array(15 * 1024 * 1024 + 1) }, 'TOO_LARGE'],
    [{ bytes: new Uint8Array([0xff, 0xd8, 0xff, 0, 0]) }, 'NOT_PNG'],
  ])('입력 거부 %o → %s, 네트워크 호출 없음', async (patch, err) => {
    const { deps, calls } = setup({});
    const bytes = (patch as { bytes?: Uint8Array }).bytes;
    const r = await ingestVerifiedPng(deps, { ...input, ...(bytes ? { sha256: sha(bytes) } : {}), ...patch } as never);
    expect(r).toEqual({ ok: false, stage: 'input', error: err });
    expect(calls).toHaveLength(0);
  });

  it('권한 없음(Storage 정책 403) → 등록·검증 안 함', async () => {
    const { deps, calls, verify } = setup({ upload: json(403, { statusCode: '403', error: 'Unauthorized' }) });
    expect(await ingestVerifiedPng(deps, input)).toEqual({ ok: false, stage: 'upload', error: 'FORBIDDEN' });
    expect(calls).toHaveLength(2);
    expect(verify).not.toHaveBeenCalled();
  });

  it('재시도: 객체는 있으나 미등록(이전 시도 중단) → 등록·검증 이어서, reused', async () => {
    const { deps } = setup({ upload: json(400, { statusCode: '409', error: 'Duplicate' }) });
    expect(await ingestVerifiedPng(deps, input)).toMatchObject({ ok: true, asset_id: AID, reused: true });
  });

  it('이미 server_verified 로 등록 → 업로드·검증 없이 재사용', async () => {
    const { deps, calls, verify } = setup({ lookup: [json(200, [{ id: AID, sha256: input.sha256, sha256_source: 'server_verified' }])] });
    expect(await ingestVerifiedPng(deps, input)).toMatchObject({ ok: true, asset_id: AID, reused: true });
    expect(calls).toHaveLength(1);
    expect(verify).not.toHaveBeenCalled();
  });

  it('등록됐으나 검증 전 → 재검증만', async () => {
    const { deps, calls, verify } = setup({ lookup: [json(200, [{ id: AID, sha256: input.sha256, sha256_source: 'client_declared' }])] });
    expect(await ingestVerifiedPng(deps, input)).toMatchObject({ ok: true, reused: true });
    expect(calls).toHaveLength(1);
    expect(verify).toHaveBeenCalledOnce();
  });

  it('동시 등록(23505) → 다시 조회해 같은 자산 사용', async () => {
    const { deps } = setup({
      lookup: [json(200, []), json(200, [{ id: AID, sha256: input.sha256, sha256_source: 'client_declared' }])],
      register: json(409, { code: '23505', message: 'duplicate' }),
    });
    expect(await ingestVerifiedPng(deps, input)).toMatchObject({ ok: true, asset_id: AID });
  });

  it('등록 거부(건 종료 등 DB 오류) → 실패, 검증 안 함', async () => {
    const { deps, verify } = setup({ register: json(400, { code: '22023', message: 'content is closed' }) });
    expect(await ingestVerifiedPng(deps, input)).toEqual({ ok: false, stage: 'register', error: 'DB_22023' });
    expect(verify).not.toHaveBeenCalled();
  });

  it.each([
    [{ ok: true, asset_id: AID, sha256_source: 'mismatch', detected_mime: 'image/png' }, 'SERVER_MISMATCH'],
    [{ ok: false, error: 'OBJECT_CHANGED' }, 'OBJECT_CHANGED'],
  ] as [VerifyResult, string][])('서버 검증 실패 %o → 실패(발행 게이트 계속 차단)', async (v, err) => {
    const { deps } = setup({}, v);
    expect(await ingestVerifiedPng(deps, input)).toEqual({ ok: false, stage: 'verify', error: err, asset_id: AID });
  });

  it('같은 경로에 다른 SHA·mismatch 기록 → 거부', async () => {
    const a = setup({ lookup: [json(200, [{ id: AID, sha256: 'a'.repeat(64), sha256_source: 'client_declared' }])] });
    expect(await ingestVerifiedPng(a.deps, input)).toMatchObject({ ok: false, error: 'PATH_SHA_CONFLICT' });
    const b = setup({ lookup: [json(200, [{ id: AID, sha256: input.sha256, sha256_source: 'mismatch' }])] });
    expect(await ingestVerifiedPng(b.deps, input)).toMatchObject({ ok: false, stage: 'verify', error: 'SERVER_MISMATCH' });
  });

  it('네트워크 단절 → 실패 코드, 서비스 키·환경변수 미사용', async () => {
    const { deps } = setup({});
    deps.fetchFn = vi.fn(async () => { throw new Error('down'); }) as unknown as typeof fetch;
    expect(await ingestVerifiedPng(deps, input)).toEqual({ ok: false, stage: 'lookup', error: 'LOOKUP_FAILED' });
    const src = readFileSync('netlify/lib/studio/assetIngest.ts', 'utf8');
    expect(src).not.toMatch(/process\.env|SERVICE_ROLE|serviceKey/);
  });
});
