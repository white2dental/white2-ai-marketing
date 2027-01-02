// AI 이미지 제작 연결(서버). 실제 전송 스위치가 꺼진 상태와 PNG→JPEG 변환. 실제 네트워크 호출 없음
import { deflateSync, crc32 } from 'node:zlib';
import jpeg from 'jpeg-js';
import { afterEach, expect, it, vi } from 'vitest';
import { handleImageRun, IMAGE_RUN_SIGNATURE_HEADER, runImage, startImageRun, type RunDeps } from '../netlify/lib/production/imageRun';
import { pngToJpeg } from '../netlify/lib/production/pngToJpeg';
import { inspectPng } from '../netlify/lib/production/runwayResult';
import type { Rpc } from '../netlify/lib/worker/engine';
import { signTrigger } from '../netlify/lib/worker/scheduler';

const chunk = (t: string, d: Uint8Array) => { const b = Buffer.alloc(12 + d.length); b.writeUInt32BE(d.length); b.write(t, 4); b.set(d, 8); b.writeUInt32BE(crc32(b.subarray(4, 8 + d.length)), 8 + d.length); return b; };
/** 줄마다 다른 필터를 써서 만든 PNG */
function png(w: number, h: number, ch: 3 | 4, at: (x: number, y: number) => number[], filter = (y: number) => y % 5): Uint8Array {
  const raw = Buffer.alloc(h * (1 + w * ch)), px = (x: number, y: number, k: number) => (x < 0 || y < 0 ? 0 : at(x, y)[k]);
  for (let y = 0; y < h; y++) {
    const f = (raw[y * (1 + w * ch)] = filter(y));
    for (let x = 0; x < w; x++) for (let k = 0; k < ch; k++) {
      const a = px(x - 1, y, k), b = px(x, y - 1, k), c = px(x - 1, y - 1, k), p = a + b - c, [pa, pb, pc] = [p - a, p - b, p - c].map(Math.abs);
      raw[y * (1 + w * ch) + 1 + x * ch + k] = px(x, y, k) - [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][f];
    }
  }
  const ih = Buffer.alloc(13); ih.writeUInt32BE(w); ih.writeUInt32BE(h, 4); ih.set([8, ch === 3 ? 2 : 6], 8);
  return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ih), chunk('IDAT', deflateSync(raw)), chunk('IEND', new Uint8Array())]));
}

it('PNG 의 색과 위치가 JPEG 에 그대로 옮겨지고, 투명한 곳은 흰색이 된다', () => {
  const at = (x: number, y: number) => (y < 16 ? (x < 16 ? [200, 30, 30] : [30, 160, 40]) : [20 + x, 40, 200]);
  for (const ch of [3, 4] as const) {
    const b = png(32, 32, ch, (x, y) => (ch === 4 && y >= 24 ? [0, 0, 0, 0] : [...at(x, y), 255].slice(0, ch)));
    expect(inspectPng(b)).toEqual({ width: 32, height: 32 });
    const j = pngToJpeg(b)!, d = jpeg.decode(j), near = (x: number, y: number, want: number[]) => want.forEach((v, k) => expect(Math.abs(d.data[(y * 32 + x) * 4 + k] - v), `${ch} ${x},${y}`).toBeLessThan(12));
    expect([d.width, d.height]).toEqual([32, 32]);
    near(4, 4, at(4, 4)); near(28, 4, at(28, 4)); near(12, 20, at(12, 20));
    near(12, 30, ch === 4 ? [255, 255, 255] : at(12, 30));
    expect(Buffer.from(pngToJpeg(b)!).equals(Buffer.from(j))).toBe(true);
  }
});

it('다룰 수 없는 PNG 형식은 변환하지 않는다', () => {
  const b = png(8, 8, 3, () => [1, 2, 3]);
  for (const [i, v] of [[24, 16], [25, 3], [28, 1]]) { const x = b.slice(); x[i] = v; expect(pngToJpeg(x)).toBeNull(); }
});

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
const ID = '11111111-1111-4111-8111-111111111111', SECRET = 's'.repeat(40);
it('실제 전송 스위치가 꺼져 있으면 기록도 요청도 만들지 않는다', async () => {
  vi.stubEnv('SUPABASE_URL', 'https://x.test'); vi.stubEnv('SUPABASE_ANON_KEY', 'anon');
  const calls: string[] = [], rpc = { call: async (fn: string) => void calls.push(fn) } as unknown as Rpc, net = vi.fn();
  vi.stubGlobal('fetch', net);
  const go = async (role: string, body: object, ctx = 'production') => {
    const fetchFn = (async () => Response.json({ user_id: 'U', role, is_active: true })) as unknown as typeof fetch;
    const r = await startImageRun(new Request('https://s.test/api/image-run', { method: 'POST', headers: { authorization: 'Bearer t' }, body: JSON.stringify(body) }), { rpc, secret: SECRET, fetchFn, now: () => 1000, deployContext: ctx, keySet: true });
    return `${r.status} ${((await r.json()) as { error: string }).error}`;
  };
  const ok = { content_id: ID, prompt: '밝은 치과 로비', ratio: '1536:1920', no_patient: true, brief_version: '2027-01-01T00:00:00Z' };
  expect([await go('owner', ok), await go('owner', { run_id: ID }), await go('editor', ok), await go('owner', ok, 'deploy-preview'), await go('owner', { content_id: ID }),
    await go('owner', { ...ok, prompt: '김하늘 님이 임플란트를 마치고 웃는 모습', no_patient: undefined }), await go('owner', { ...ok, no_patient: 'true' })])
    .toEqual(['503 NOT_CONNECTED', '503 NOT_CONNECTED', '403 forbidden', '409 NOT_PRODUCTION', '400 INVALID_INPUT', '400 PATIENT_CHECK_REQUIRED', '400 PATIENT_CHECK_REQUIRED']);
  const deps = { rpc, provider: { submitImage: net, getTask: net } } as unknown as RunDeps, body = JSON.stringify({ id: ID, ts: 1000 });
  expect(await runImage(ID, deps)).toBe('blocked RUNWAY_LIVE_BLOCKED');
  const hit = (sig: string, now = 1000) => handleImageRun(new Request('https://s.test/x', { method: 'POST', headers: { [IMAGE_RUN_SIGNATURE_HEADER]: sig }, body }), { deps, secret: SECRET, now });
  const good = signTrigger(SECRET, `image-run:${body}`);
  expect([await hit(signTrigger(SECRET, body)), await hit(good, 9e9), await hit(good)]).toEqual(['BAD_SIGNATURE', 'STALE', 'blocked RUNWAY_LIVE_BLOCKED']);
  expect([calls, net.mock.calls.length]).toEqual([[], 0]);
});
