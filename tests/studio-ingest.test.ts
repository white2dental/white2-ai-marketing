// 서버 자산 적재 — **모의 HTTP·모의 검증기**(실제 Storage·DB 아님: 실제 DB 정책은 supabase/tests/studio_ingest_test.sql)
// 이미지는 서버 fixture(코드로 만든 비환자 그라데이션 PNG)
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { ingestPath, ingestVerifiedPng, readPngSize, type IngestDeps } from '../netlify/lib/studio/assetIngest';
import type { VerifyResult } from '../netlify/lib/studio/assetVerify';
import { fixturePng, handleIngestRequest, type IngestEntryEnv } from '../netlify/lib/studio/ingestEnv';

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const CID = '11111111-2222-4333-8444-555555555555';
const AID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const UID = '00000000-0000-4000-8000-000000000004';
const PNG = fixturePng();
const input = { contentId: CID, bytes: PNG, sha256: sha(PNG), source: 'fixture', nonPatient: true as const };
const json = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s });
const row = (src: string, h = input.sha256) => json(200, [{ id: AID, sha256: h, sha256_source: src }]);
const OK: VerifyResult = { ok: true, asset_id: AID, sha256_source: 'server_verified', detected_mime: 'image/png' };

type R = { stage?: Response; lookup?: Response[]; upload?: Response | (() => Promise<Response>); register?: Response };
function setup(r: R = {}, v: VerifyResult = OK) {
  const lookups = r.lookup ?? [json(200, [])];
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (url.includes('/rest/v1/studio_briefs')) return r.stage ?? json(200, [{ stage: 'production' }]);
    if (url.includes('/rest/v1/content_assets')) return lookups.shift() ?? json(200, []);
    if (url.includes('/storage/v1/object/')) return typeof r.upload === 'function' ? r.upload() : r.upload ?? json(200, {});
    return r.register ?? json(200, { asset_id: AID });
  }) as unknown as typeof fetch;
  const verify = vi.fn(async () => v);
  const deps: IngestDeps = { fetchFn, supabaseUrl: 'https://x.supabase.co/', anonKey: 'anon-public', userToken: 'user-jwt', verify };
  return { deps, calls, verify };
}

describe('assetIngest (모의 HTTP)', () => {
  it('PNG 구조 일부 검사·결정적 경로가 Storage/DB 정책 형식과 일치', () => {
    expect(readPngSize(PNG)).toEqual({ width: 64, height: 64 });
    expect(readPngSize(PNG.slice(0, -1))).toBeNull();
    expect(sha(fixturePng())).toBe(input.sha256);
    const p = ingestPath(CID, input.sha256);
    expect(p).not.toBe(ingestPath(CID, 'a'.repeat(64)));
    expect(p).toMatch(new RegExp(`^${CID}/[0-9a-f-]{36}\\.png$`));
  });

  it('건 단계 확인→업로드→등록→서버 검증, 사용자 토큰만·덮어쓰기 금지', async () => {
    const { deps, calls, verify } = setup();
    const path = ingestPath(CID, input.sha256);
    expect(await ingestVerifiedPng(deps, input)).toEqual({ ok: true, asset_id: AID, storage_path: path, sha256: input.sha256, width: 64, height: 64, reused: false });
    expect(calls.map((c) => c.url.slice(21))).toEqual([`/rest/v1/studio_briefs?select=stage&content_id=eq.${CID}`,
      expect.stringContaining(`content_id=eq.${CID}&storage_path=`), `/storage/v1/object/content-studio/${path}`, '/rest/v1/rpc/studio_register_asset']);
    for (const c of calls) expect(c.init.headers).toMatchObject({ authorization: 'Bearer user-jwt', apikey: 'anon-public' });
    expect(calls[2].init.headers).toMatchObject({ 'x-upsert': 'false' });
    expect(JSON.parse(String(calls[3].init.body))).toMatchObject({ p_content_id: CID, p_mime: 'image/png', p_size: PNG.length,
      p_role: 'other', p_sensitivity: 'none', p_sha256: input.sha256 });
    expect(verify).toHaveBeenCalledWith(AID);
  });

  it('바이트 스냅샷: 호출 중 원본을 바꿔도 같은 바이트를 업로드', async () => {
    const bytes = fixturePng();
    let uploaded: Uint8Array | null = null;
    const s = setup();
    const orig = s.deps.fetchFn;
    s.deps.fetchFn = (async (url: string, init: RequestInit) => {
      bytes.fill(0); // 첫 조회 대기 중 원본 변조
      if (init.body instanceof Blob) uploaded = new Uint8Array(await init.body.arrayBuffer());
      return orig(url, init);
    }) as typeof fetch;
    expect(await ingestVerifiedPng(s.deps, { ...input, bytes })).toMatchObject({ ok: true });
    expect(uploaded && sha(uploaded)).toBe(input.sha256);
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

  it.each([
    [json(200, []), 'CONTENT_NOT_FOUND'], // RLS: 비관리자·없는 건
    [json(200, [{ stage: 'approved' }]), 'CONTENT_CLOSED'],
    [json(200, [{ stage: 'withdrawn' }]), 'CONTENT_CLOSED'],
    [json(401, {}), 'FORBIDDEN'],
  ])('건 단계 확인 실패 → 업로드·재사용·검증 없음 (%#)', async (stage, err) => {
    const s = setup({ stage, lookup: [row('server_verified')] });
    expect(await ingestVerifiedPng(s.deps, input)).toEqual({ ok: false, stage: 'lookup', error: err });
    expect(s.calls).toHaveLength(1);
    expect(s.verify).not.toHaveBeenCalled();
  });

  it('Storage 정책 403 → FORBIDDEN, 등록·검증 없음', async () => {
    const { deps, verify } = setup({ upload: json(403, {}) });
    expect(await ingestVerifiedPng(deps, input)).toEqual({ ok: false, stage: 'upload', error: 'FORBIDDEN' });
    expect(verify).not.toHaveBeenCalled();
  });

  it('재시도: 객체만 있음(409)·동시 등록(23505)·기존 자산 → 같은 자산, 재사용도 항상 서버 재검증', async () => {
    expect(await ingestVerifiedPng(setup({ upload: json(400, { statusCode: '409', error: 'Duplicate' }) }).deps, input))
      .toMatchObject({ ok: true, asset_id: AID, reused: true });
    expect(await ingestVerifiedPng(setup({ lookup: [json(200, []), row('client_declared')], register: json(409, { code: '23505' }) }).deps, input))
      .toMatchObject({ ok: true, asset_id: AID });
    for (const src of ['server_verified', 'client_declared']) {
      const s = setup({ lookup: [row(src)] });
      expect(await ingestVerifiedPng(s.deps, input)).toMatchObject({ ok: true, asset_id: AID, reused: true });
      expect(s.calls).toHaveLength(2); // 단계·조회만, 업로드·등록 없음
      expect(s.verify).toHaveBeenCalledWith(AID);
    }
  });

  it('재사용이라도 서버 재검증 거부(읽기 전용 사용자 42501·객체 교체) → 실패', async () => {
    for (const error of ['RECORD_FAILED', 'OBJECT_CHANGED']) {
      expect(await ingestVerifiedPng(setup({ lookup: [row('server_verified')] }, { ok: false, error }).deps, input))
        .toEqual({ ok: false, stage: 'verify', error, asset_id: AID });
    }
  });

  it('등록 거부·검증 실패·지문 충돌 → 실패(발행 게이트 계속 차단)', async () => {
    const closed = setup({ register: json(400, { code: '22023' }) });
    expect(await ingestVerifiedPng(closed.deps, input)).toEqual({ ok: false, stage: 'register', error: 'DB_22023' });
    expect(closed.verify).not.toHaveBeenCalled();
    expect(await ingestVerifiedPng(setup({}, { ...OK, sha256_source: 'mismatch' }).deps, input))
      .toEqual({ ok: false, stage: 'verify', error: 'SERVER_MISMATCH', asset_id: AID });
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

describe('POST /api/studio-asset-ingest 진입(모의 인증)', () => {
  const req = (body: unknown, token: string | null = 'sess-token', method = 'POST') => new Request('https://h/api/studio-asset-ingest',
    { method, headers: token ? { authorization: `Bearer ${token}` } : {}, ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) });
  function env(role: string | null | 'unreachable' = 'editor', deps = true) {
    const fakeDeps = setup().deps;
    const e: IngestEntryEnv = {
      verifyAdmin: vi.fn(async () => (role === null || role === 'unreachable' ? role : { userId: UID, role })),
      deps: vi.fn(() => (deps ? fakeDeps : null)),
      ingest: vi.fn(async () => ({ ok: true as const, asset_id: AID, storage_path: 'p', sha256: input.sha256, width: 64, height: 64, reused: false })),
    };
    return { e, fakeDeps };
  }

  it('세션 토큰→user_id 도출, editor 이상만, 서버 fixture 만 적재', async () => {
    const { e, fakeDeps } = env('editor');
    const res = await handleIngestRequest(req({ content_id: CID, source: 'fixture', user_id: 'x' }), e);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, asset_id: AID });
    expect(e.verifyAdmin).toHaveBeenCalledWith('sess-token');
    expect(e.deps).toHaveBeenCalledWith('sess-token', UID);
    expect(e.ingest).toHaveBeenCalledWith(fakeDeps, expect.objectContaining({ contentId: CID, sha256: input.sha256, nonPatient: true, source: 'fixture' }));
  });

  it.each([
    [req({}, null), env(), 401],
    [req({}, 'x', 'GET'), env(), 405],
    [req({ content_id: CID, source: 'fixture' }), env('viewer'), 403],
    [req({ content_id: CID, source: 'fixture' }), env(null), 403],
    [req({ content_id: CID, source: 'fixture' }), env('unreachable'), 502],
    [req({ content_id: 'nope', source: 'fixture' }), env(), 400],
    [req({ content_id: CID, source: 'https://evil/x.png' }), env(), 400],
    [req({ content_id: CID, source: 'fixture' }), env('editor', false), 503],
  ])('거부 %# → 적재 호출 없음', async (r, { e }, status) => {
    expect((await handleIngestRequest(r, e)).status).toBe(status);
    expect(e.ingest).not.toHaveBeenCalled();
  });

  it('적재 실패는 2xx 아님(검증 실패 → 발행 불가 유지)', async () => {
    const { e } = env();
    e.ingest = vi.fn(async () => ({ ok: false as const, stage: 'verify' as const, error: 'SERVER_MISMATCH', asset_id: AID }));
    expect((await handleIngestRequest(req({ content_id: CID, source: 'fixture' }), e)).status).toBe(409);
  });
});
