/**
 * 적재 서버 진입: 기존 관리자 인증(verifyAdmin, 세션 토큰 → user_id·역할) → editor 이상 → 의존성 조립 → 적재.
 * 환경변수는 여기서만 읽고, 서비스 키는 verify 클로저 안에만 둔다(응답·로그 미기록).
 * 현재 입력 출처는 서버가 만든 비환자 fixture 1종뿐(downloader 는 IngestInput 계약으로 후속 연결).
 */
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { bearer, json, serviceRpc, supabaseUrl, verifyAdmin } from '../worker/server.ts';
import { ingestVerifiedPng, type IngestDeps } from './assetIngest.ts';
import { verifyAsset } from './assetVerify.ts';

export function ingestDepsFromEnv(userToken: string, userId: string): IngestDeps | null {
  const url = supabaseUrl();
  const anon = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const rpc = serviceRpc();
  if (!url || !anon || !key || !rpc || !userToken) return null;
  return {
    fetchFn: fetch,
    supabaseUrl: url,
    anonKey: anon,
    userToken,
    verify: (assetId) => verifyAsset({ rpc, fetchFn: fetch, supabaseUrl: url, serviceKey: key }, assetId, userId),
  };
}

function crc32(b: Buffer): number {
  let c = ~0;
  for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
  return ~c >>> 0;
}
function pngChunk(type: string, data: Buffer): Buffer {
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const out = Buffer.alloc(8 + data.length + 4);
  out.writeUInt32BE(data.length, 0);
  td.copy(out, 4);
  out.writeUInt32BE(crc32(td), 8 + data.length);
  return out;
}

/** 비환자·비식별 시험 이미지: 64×64 색 그라데이션(글자·얼굴·로고 없음), 항상 같은 바이트 */
export function fixturePng(): Uint8Array {
  const w = 64, h = 64;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc(h * (1 + w * 3));
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = y * (1 + w * 3) + 1 + x * 3;
      raw[o] = 11 + x * 2; raw[o + 1] = 59 + y * 2; raw[o + 2] = 96 + x + y;
    }
  }
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return new Uint8Array(Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0))]));
}

const RANK: Record<string, number> = { viewer: 10, editor: 20, admin: 30, owner: 40 };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type IngestEntryEnv = {
  verifyAdmin: (token: string) => ReturnType<typeof verifyAdmin>;
  deps: (token: string, userId: string) => IngestDeps | null;
  ingest: typeof ingestVerifiedPng;
};
const DEFAULT_ENV: IngestEntryEnv = { verifyAdmin: (t) => verifyAdmin(t), deps: ingestDepsFromEnv, ingest: ingestVerifiedPng };

/** POST { content_id, source: "fixture" } — 토큰과 사용자 ID 는 같은 세션에서만 도출(본문의 사용자 값 무시) */
export async function handleIngestRequest(req: Request, env: IngestEntryEnv = DEFAULT_ENV): Promise<Response> {
  if (req.method !== 'POST') return json(405, { ok: false, error: 'method_not_allowed' });
  const token = bearer(req);
  if (!token) return json(401, { ok: false, error: 'unauthorized' });
  const user = await env.verifyAdmin(token);
  if (user === 'unreachable') return json(502, { ok: false, error: 'upstream_unreachable' });
  if (!user || (RANK[user.role] ?? 0) < RANK.editor) return json(403, { ok: false, error: 'forbidden' });

  let body: { content_id?: unknown; source?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return json(400, { ok: false, error: 'INVALID_JSON' });
  }
  const contentId = typeof body?.content_id === 'string' ? body.content_id : '';
  if (!UUID_RE.test(contentId)) return json(400, { ok: false, error: 'INVALID_CONTENT_ID' });
  if (body.source !== 'fixture') return json(400, { ok: false, error: 'SOURCE_NOT_ALLOWED' });

  const deps = env.deps(token, user.userId);
  if (!deps) return json(503, { ok: false, error: 'NOT_CONFIGURED' });
  const bytes = fixturePng();
  const r = await env.ingest(deps, {
    contentId, bytes, sha256: createHash('sha256').update(bytes).digest('hex'),
    role: 'reference', source: 'fixture', nonPatient: true,
  });
  if (r.ok) return json(200, r);
  return json(r.error === 'FORBIDDEN' ? 403 : r.stage === 'input' ? 400 : r.error === 'CONTENT_NOT_FOUND' ? 404 : 409, r);
}
