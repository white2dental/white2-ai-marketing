// 업로드 공통 기반(서버): 파일 확인·임시 주소·전송 절차. 실제 네트워크·매체 호출 없음
import { expect, it, vi } from 'vitest';
import { deliver, Rejected, type Adapter } from '../netlify/lib/publishing/deliver';
import { readMedia } from '../netlify/lib/publishing/mediaInfo';
import { checkMedia, mediaUrl } from '../netlify/lib/publishing/mediaStore';
import type { Rpc } from '../netlify/lib/worker/engine';
import { channelState, moveUp } from '../src/modules/publishing/postView';
import { kindOf, type PublishPost } from '../src/services/publishService';

const bin = (s: string) => new Uint8Array(Buffer.from(s, 'base64'));
/** ffmpeg 시험 무늬 64x36 1초(H.264) */
const MP4 = bin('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');
/** ffmpeg 시험 무늬 48x60 */
const JPG = bin('/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYwLjMxLjEwMgD/2wBDAAgoKC8oLzc3Nzc3N0E8QUNDQ0FBQUFDQ0NISEhVVVVISEhDQ0hIUFBVVVxfXFdXVVdfX2RkZHh4c3OMjJGsrM//xACWAAEAAwEBAQAAAAAAAAAAAAAHBgAFCAMEAQADAQEBAQEBAAAAAAAAAAAHBQYABAgDAgEQAAECAwYEBgMBAQAAAAAAAAEAAxGBAiGxMkLBBNFBMRJhIlFxE6EUkfBi4hEAAQIDBQUGBQIHAQAAAAAAAQACEQMhgTKxEgQzQVExBcJDkdGCcdLwYROhQiIU4vGSFbLBI//AABEIADwAMAMBEgACEgADEgD/2gAMAwEAAhEDEQA/ABJrGJ3JD2W17wXao9osp/0eh8YC/wBlyPulMAA4wKoNPtW24FR8yY6U0vYYOHI0PMw3rXaPaCTG3p4rfeyz0UuJD5sMopxPL59kYZe+xWeuku1LmNYWxZmzVH7YwhEc6wpRSvSySZxJiTlJJ33l8f53x+XsjDn3Q0KL3cZlch8OlZ6mbCO7JH85gjuy6F9A0yB9s1I3+9f+ru1G1dZgEofg/H5vkjDl2/8AST3cBlegX/lc1PtQ9f8AKgUy8FyZvsf+l7Lu5c6c68VyajZOsxCP2/ISCRb0WC/lnovSQ1DJvKIPA/MEI5e9K9ZM/i2tdLa4iXmzU5RAINI0oa7oVVT0rvfR2k9tYBO9EWz3h+QsuEQyE+tnl8Y8o87ESn3ilrSSKqV0+ybbiVaTWNlvc1ogOA+tcUq10ihrtFgAAHsIL6HcBlemTLwWZeCi9RsnWYhbUbJ1mIRC/lnoq/lnorWXvWl7026V3vo7S3Su99HaRC7jMrlXcZlcrRl0LMuhNdRtXWYBbUbV1mAXT7uAyvVdwGV68LMvBZl4JTqNk6zELajZOsxCIX8s9FX8s9FbS960vemvSu99HaW6V3vo7SIXcZlcq7jMrlaMuhZl0JtqNq6zALajauswC7ZdwGV6ilO4DrYEPMQI+kecLYwTZl4Kd++1hqHfjzQ/1GydZiFVT9M8sLYtrDjx9lDH8s9FpvNkw6WIry96HzNdK4P8B8SV9K730dpculcNHnz1zZYZa8o8YcUHO4zK5SurbV11Eg0/fBHVl0KJl6yW4CjvAeaf6jauswCj5uqY95cA6sNw4e6dHcBleo49uKRSRCr64ryYy8ESmdPmk3meLvhTrUbJ1mISV85s5ha2IjDn7+5UEfyz0WZU4HIQjNK5e9EAaGa2MSzxPwqv6V3vo7S6entMnPm/VlhD6R9uKNHcZlctxxmo1ExH9JcbLoXeWGWKwsXbqNq6zAJ/MkOmPLgRWHOPD2UxY3VAIEKvrijJrGJ3KFmSXEbvmxVb7pX8MwTnZWxEePyUh0+1bbgV0ZU/RWLI/rooixmlqouVpXPoHMjwJMcFpm5Jpume52WLWxuxde45QImm+IC/fVe69fZXudzRQYEVfXFIlDTdVIJooJ9TSCevsizK0cxo5t8T5IFmfOaYCZMAHIBzgMUMZmlexxaS2n1PkriRWW2Nff6GCi7+3qIJjT98EXtuuVVAGusj0NR4owS+oSgbr/BvxIou08kCkqX/AGN8lKCS6S3M6Bhw/oFfyRnmAO/cDGhqOXAraoYrBAsPtyUwYzS1SFurZNutf7kCH+y+8zcuSTqZbWlziQBQRFXGEYNh+YwAiF8Oq916+yvQbNysRBp/Z4JaawCd6lZpzFcj7xRGl6yW9ocA+v0HmhHp9k23Er//2Q==');
const at = (b: Uint8Array, s: string) => Buffer.from(b).indexOf(s);
const edit = (b: Uint8Array, f: (c: Uint8Array, v: DataView) => void) => { const c = b.slice(); f(c, new DataView(c.buffer)); return c; };

it('이미지·영상의 실제 크기와 길이를 읽는다', () => {
  expect(readMedia(JPG, 'image/jpeg')).toEqual({ width: 48, height: 60 });
  expect(readMedia(MP4, 'video/mp4')).toEqual({ width: 64, height: 36, duration_ms: 1000, codec: 'avc1' });
  // 휴대폰 세로 영상(90도 회전 표시)
  const m = at(MP4, 'tkhd') + 4 + 40;
  expect(readMedia(edit(MP4, (_, v) => { v.setInt32(m, 0); v.setInt32(m + 4, 65536); }), 'video/mp4')).toMatchObject({ width: 36, height: 64 });
});

it('형식을 속였거나 잘렸거나 영상이 없는 파일은 쓰지 않는다', () => {
  expect(readMedia(MP4, 'image/jpeg')).toEqual({ error: 'TYPE' });
  expect(readMedia(JPG, 'video/mp4')).toEqual({ error: 'TYPE' });
  expect(readMedia(JPG.slice(0, 300), 'image/jpeg')).toEqual({ error: 'BROKEN' });
  expect(readMedia(MP4.slice(0, MP4.length - 50), 'video/mp4')).toEqual({ error: 'BROKEN' });
  expect(readMedia(new Uint8Array(0), 'video/mp4')).toEqual({ error: 'TYPE' });
  expect(readMedia(edit(MP4, (c) => c.set(Buffer.from('qt  '), 8)), 'video/mp4')).toEqual({ error: 'QUICKTIME' });
  expect(readMedia(edit(MP4, (c) => c.set(Buffer.from('soun'), at(MP4, 'hdlr') + 12)), 'video/mp4')).toEqual({ error: 'NO_VIDEO' });
  expect(readMedia(edit(MP4, (_, v) => v.setUint32(at(MP4, 'mvhd') + 4 + 16, 0)), 'video/mp4')).toEqual({ error: 'DURATION' });
  // 어느 위치에서 잘려도 예외를 던지지 않는다
  for (let i = 0; i < MP4.length; i += 7) expect(readMedia(MP4.slice(0, i), 'video/mp4')).toHaveProperty('error');
});

const store = (fetchFn: unknown) => ({ fetchFn: fetchFn as typeof fetch, supabaseUrl: 'https://x.test', serviceKey: 'sb_secret_test' });

it('서버 확인: 내려받은 파일의 ETag 와 값을 기록하고, 크기가 다르면 기록하지 않는다', async () => {
  const calls: [string, Record<string, unknown>][] = [];
  const rpc = { call: async (fn: string, a: Record<string, unknown>) => { calls.push([fn, a]); return fn.endsWith('target') ? { path: 'p/f.jpg', etag: '"e"', size: JPG.length, mime: 'image/jpeg' } : 'verified'; } } as unknown as Rpc;
  expect(await checkMedia({ ...store(async () => new Response(JPG, { headers: { etag: '"e"' } })), rpc }, 'M', 'U')).toEqual({ ok: true, error: null });
  expect(calls[1]).toEqual(['svc_publish_media_checked', { p_media_id: 'M', p_user: 'U', p_etag: '"e"', p_size: JPG.length, p_info: { width: 48, height: 60, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) } }]);
  calls.length = 0;
  expect(await checkMedia({ ...store(async () => new Response(JPG.slice(1))), rpc }, 'M', 'U')).toEqual({ ok: false, error: 'OBJECT_CHANGED' });
  expect(calls).toHaveLength(1);
});

it('임시 주소: 이 버킷의 서명 주소만 받아들인다', async () => {
  const f = vi.fn(async () => Response.json({ signedURL: '/object/sign/publish-media/p/f.jpg?token=t' }));
  expect(await mediaUrl(store(f), 'p/f.jpg')).toBe('https://x.test/storage/v1/object/sign/publish-media/p/f.jpg?token=t');
  expect(f).toHaveBeenCalledWith('https://x.test/storage/v1/object/sign/publish-media/p/f.jpg', expect.objectContaining({ method: 'POST', body: '{"expiresIn":3600}' }));
  await expect(mediaUrl(store(async () => Response.json({ signedURL: 'https://evil.test/a' })), 'p/f.jpg')).rejects.toThrow('SIGN_FAILED');
  await expect(mediaUrl(store(async () => new Response('', { status: 400 })), 'p/f.jpg')).rejects.toThrow('SIGN_FAILED');
});

const run = async (a: Partial<Adapter>, over: Record<string, unknown> = {}) => {
  const log: string[] = [];
  const rpc = { call: async (fn: string, args: Record<string, unknown>) => {
    if (over[fn] instanceof Error) throw over[fn];
    log.push(fn === 'svc_publish_finish' ? `${args.p_status}:${args.p_error ?? args.p_external_id}` : fn.replace('svc_publish_', ''));
    return over[fn] ?? (fn === 'svc_publish_claim' ? { delivery_id: 'D', kind: 'image', title: 't', body: 'b', media: [] } : null);
  } } as unknown as Rpc;
  const adapter: Adapter = { channel: 'facebook', prepare: async () => { log.push('prepare'); }, publish: async () => { log.push('publish'); return { external_id: '1', permalink: 'https://f.test/1' }; }, ...a };
  return { out: await deliver({ rpc, url: async (p) => p }, adapter, 'P', 'U'), log };
};

it('전송: 준비 → 기록 → 공개 → 결과 순서', async () => {
  expect(await run({})).toEqual({ out: { status: 'published', permalink: 'https://f.test/1', error: null }, log: ['claim', 'prepare', 'sending', 'publish', 'published:1'] });
});

it('이미 보낸 매체면 아무것도 부르지 않는다', async () => {
  expect(await run({}, { svc_publish_claim: { blocked: 'published' } })).toEqual({ out: { status: 'blocked', by: 'published' }, log: ['claim'] });
});

it('준비 실패·기록 실패면 공개 요청을 하지 않는다', async () => {
  expect((await run({ prepare: async () => { throw new Error('token=secret'); } })).log).toEqual(['claim', 'not_sent:PREPARE_FAILED']);
  expect((await run({}, { svc_publish_sending: new Error('off') })).log).toEqual(['claim', 'prepare', 'not_sent:NOT_RECORDED']);
});

it('분명한 거부만 거부로, 나머지는 결과 모름으로 남긴다', async () => {
  const fail = (e: unknown) => run({ publish: async () => { throw e; } });
  expect((await fail(new Rejected('PERMISSION'))).log.at(-1)).toBe('rejected:PERMISSION');
  expect((await fail(new Rejected('원문 token=abc'))).log.at(-1)).toBe('rejected:REJECTED');
  expect((await fail(new Error('timeout'))).log.at(-1)).toBe('uncertain:NO_ANSWER');
  expect((await run({ publish: async () => ({ external_id: '', permalink: null }) })).log.at(-1)).toBe('uncertain:NO_ID');
  expect((await run({ publish: async () => ({ external_id: '1', permalink: 'javascript:x' }) })).out).toMatchObject({ status: 'published', permalink: null });
});

it('화면: 섞인 파일·큰 영상은 담지 않고, 매체 상태는 보낸 기록을 먼저 보여준다', () => {
  const f = (type: string, size = 1) => ({ type, size });
  expect([kindOf([f('image/png'), f('image/webp')]), kindOf([f('video/mp4')])]).toEqual(['image', 'video']);
  for (const bad of [[], [f('image/png'), f('video/mp4')], [f('video/mp4'), f('video/mp4')], [f('video/quicktime')], [f('video/mp4', 50 * 1024 * 1024 + 1)], Array(11).fill(f('image/png'))]) expect(() => kindOf(bad)).toThrow();
  expect(moveUp(['a', 'b', 'c'], 2)).toEqual(['a', 'c', 'b']);
  expect(moveUp(['a', 'b'], 0)).toEqual(['a', 'b']);
  const post = (status: string | null, why: string[] = []) => ({ kind: 'image', status: 'draft', issues: { common: [], channels: { facebook: why } }, deliveries: status ? [{ channel: 'facebook', status, permalink: null, error: null }] : [] }) as unknown as PublishPost;
  const label = (...a: Parameters<typeof post>) => channelState(post(...a), 'facebook').label;
  expect([label(null), label(null, ['x']), label('not_sent'), label('uncertain', ['x']), label('published')])
    .toEqual(['확정하면 올릴 수 있음', '조건 안 맞음', '확정하면 올릴 수 있음', '결과 확인 필요 · 다시 올리지 마세요', '올라감']);
});
