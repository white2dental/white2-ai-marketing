// YouTube 비공개 업로드 코어: 가상 토큰·영상과 모의 fetch 만 사용(실제 Google 호출 없음)
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { OFFICIAL_CHANNEL_ID, SCOPE } from '../netlify/lib/youtube/oauth';
import { isSessionUrl, MAX_VIDEO_BYTES, UPLOAD_ENDPOINT, UPLOAD_SCOPE, uploadPrivateVideo, type PrivateVideo, type UploadGrant } from '../netlify/lib/youtube/private-upload';

const TOKEN = 'fake-upload-token', ID = 'AbCdEfGhI_1', RAW = 'provider-raw-text';
const SESSION = `${UPLOAD_ENDPOINT}?uploadType=resumable&upload_id=fake_session-1&part=snippet,status`;
const mp4 = (size = 32) => { const b = new Uint8Array(size); b.set([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]); return b; };
const GRANT: UploadGrant = { accessToken: TOKEN, scope: `${UPLOAD_SCOPE} ${SCOPE}`, verifiedChannelId: OFFICIAL_CHANNEL_ID };
const VIDEO: PrivateVideo = { bytes: mp4(), title: '가상 시험 영상', description: '설명' };
const resource = (status: object = {}, snippet: object = {}) => ({
  id: ID, snippet: { channelId: OFFICIAL_CHANNEL_ID, ...snippet }, status: { privacyStatus: 'private', uploadStatus: 'uploaded', ...status },
});
const j = (s: number, b: unknown) => new Response(JSON.stringify(b), { status: s });
const init = (location: string | null = SESSION, status = 200) => new Response(null, { status, headers: location === null ? {} : { location } });

async function run(o: { init?: () => Response; put?: () => Response; grant?: Partial<UploadGrant>; video?: object; save?: () => Promise<void> } = {}) {
  const calls: { url: string; init: RequestInit }[] = [];
  const order: string[] = [];
  const fetchFn = vi.fn(async (url: unknown, i?: RequestInit) => {
    calls.push({ url: String(url), init: i! });
    order.push(i!.method!);
    return i!.method === 'POST' ? (o.init ?? init)() : (o.put ?? (() => j(201, resource())))();
  });
  const saveSession = vi.fn(async () => { order.push('save'); await o.save?.(); });
  const logs = (['log', 'info', 'warn', 'error'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
  const result = await uploadPrivateVideo({ ...GRANT, ...o.grant }, { ...VIDEO, ...o.video }, { fetchFn: fetchFn as typeof fetch, saveSession });
  for (const l of logs) { expect(l).not.toHaveBeenCalled(); l.mockRestore(); }
  // 모든 경우: 토큰·세션 주소·공급사 원문 비노출
  for (const secret of [TOKEN, 'upload_id', 'googleapis', RAW]) expect(JSON.stringify(result)).not.toContain(secret);
  return { result, calls, order, saveSession };
}

it('비공개·알림 없음으로 세션 1회 + PUT 1회만 보내고 응답을 확인한 뒤 성공한다', async () => {
  const { result, calls, order, saveSession } = await run();
  expect(result).toEqual({ status: 'uploaded_private', code: 'PRIVATE_VERIFIED', video_id: ID });
  expect(order).toEqual(['POST', 'save', 'PUT']);
  expect(saveSession).toHaveBeenCalledWith(SESSION);
  const u = new URL(calls[0].url);
  expect(u.origin + u.pathname).toBe(UPLOAD_ENDPOINT);
  expect(Object.fromEntries(u.searchParams)).toEqual({ uploadType: 'resumable', part: 'snippet,status', notifySubscribers: 'false' });
  expect(JSON.parse(calls[0].init.body as string)).toEqual({ snippet: { title: VIDEO.title, description: VIDEO.description }, status: { privacyStatus: 'private' } });
  expect(calls[0].init).toMatchObject({ redirect: 'error', headers: { authorization: `Bearer ${TOKEN}`, 'x-upload-content-type': 'video/mp4', 'x-upload-content-length': '32' } });
  expect(calls[1]).toMatchObject({ url: SESSION, init: { redirect: 'manual', headers: { 'content-type': 'video/mp4' } } });
  expect(calls[1].init.body).toBe(VIDEO.bytes);
  for (const c of calls) expect(c.init.signal).toBeInstanceOf(AbortSignal);
});

it('공개·예약 값을 억지로 넣어도 요청에 실리지 않는다', async () => {
  const { calls } = await run({ video: { privacyStatus: 'public', publishAt: '2030-01-01T00:00:00Z', notifySubscribers: true, status: { privacyStatus: 'public' } } });
  expect(JSON.parse(calls[0].init.body as string).status).toEqual({ privacyStatus: 'private' });
  expect(calls[0].url + String(calls[0].init.body)).not.toMatch(/public|publishAt|notifySubscribers=true/);
});

it.each<[string, Partial<UploadGrant>, object]>([
  ['TOKEN_MISSING', { accessToken: '' }, {}],
  ['TOKEN_MISSING', { accessToken: 'a\r\nb' }, {}],
  ['SCOPE_MISMATCH', { scope: SCOPE }, {}],
  ['SCOPE_MISMATCH', { scope: UPLOAD_SCOPE }, {}],
  ['SCOPE_MISMATCH', { scope: `${UPLOAD_SCOPE} ${SCOPE} https://www.googleapis.com/auth/youtube` }, {}],
  ['CHANNEL_NOT_VERIFIED', { verifiedChannelId: 'UCother' }, {}],
  ['NOT_MP4', {}, { bytes: new Uint8Array(32) }],
  ['NOT_MP4', {}, { bytes: new Uint8Array(0) }],
  ['VIDEO_TOO_LARGE', {}, { bytes: mp4(MAX_VIDEO_BYTES + 1) }],
  ['TITLE_INVALID', {}, { title: ' ' }],
  ['TITLE_INVALID', {}, { title: '가'.repeat(101) }],
  ['TITLE_INVALID', {}, { title: '<b>' }],
  ['DESCRIPTION_INVALID', {}, { description: '가'.repeat(1667) }],
  ['SENSITIVE_TEXT', {}, { description: `w2a_${'0'.repeat(64)}` }],
])('전제가 맞지 않으면 요청하지 않는다: %s', async (code, grant, video) => {
  const { result, calls } = await run({ grant, video });
  expect(result).toEqual({ status: 'blocked', code });
  expect(calls).toHaveLength(0);
});

it.each([
  [400, 'REQUEST_REJECTED'], [401, 'TOKEN_INVALID'], [403, 'PERMISSION_OR_QUOTA'], [429, 'RATE_LIMITED'], [503, 'API_UNAVAILABLE'], [302, 'INIT_UNEXPECTED'], [201, 'INIT_UNEXPECTED'],
])('세션 시작 %i 는 파일을 보내지 않고 끝난다', async (status, code) => {
  const { result, order } = await run({ init: () => new Response(RAW, { status, headers: { location: SESSION } }) });
  expect(result).toEqual({ status: 'not_sent', code });
  expect(order).toEqual(['POST']);
});

it('세션 시작 응답 없음·세션 저장 실패도 파일을 보내지 않는다', async () => {
  const a = await run({ init: () => { throw new Error(`${RAW} ${TOKEN}`); } });
  expect([a.result, a.order]).toEqual([{ status: 'not_sent', code: 'INIT_NO_RESPONSE' }, ['POST']]);
  const b = await run({ save: async () => { throw new Error(SESSION); } });
  expect([b.result, b.order]).toEqual([{ status: 'not_sent', code: 'SESSION_NOT_SAVED' }, ['POST', 'save']]);
});

const Q = 'uploadType=resumable&upload_id=abc';
it.each([
  null, '', `/upload/youtube/v3/videos?${Q}`,
  `http://www.googleapis.com/upload/youtube/v3/videos?${Q}`,
  `https://evil.test/upload/youtube/v3/videos?${Q}`,
  `https://www.googleapis.com.evil.test/upload/youtube/v3/videos?${Q}`,
  `https://www.googleapis.com@evil.test/upload/youtube/v3/videos?${Q}`,
  `https://www.googleapis.com:8443/upload/youtube/v3/videos?${Q}`,
  `https://www.googleapis.com/upload/youtube/v3/videos/../x?${Q}`,
  `https://www.googleapis.com/youtube/v3/videos?${Q}`,
  UPLOAD_ENDPOINT, `${UPLOAD_ENDPOINT}?uploadType=resumable`, `${UPLOAD_ENDPOINT}?upload_id=abc`,
  `${UPLOAD_ENDPOINT}?uploadType=media&upload_id=abc`, `${UPLOAD_ENDPOINT}?${Q}&upload_id=def`, `${UPLOAD_ENDPOINT}?uploadType=resumable&upload_id=a%0Ab`,
  `${UPLOAD_ENDPOINT}?${Q}&part=snippet`, `${UPLOAD_ENDPOINT}?${Q}&notifySubscribers=true`, `${UPLOAD_ENDPOINT}?${Q}&redirect=https://evil.test`, `${UPLOAD_ENDPOINT}?${Q}#x`,
])('허용하지 않은 세션 주소는 저장도 전송도 하지 않는다: %s', async (location) => {
  expect(isSessionUrl(location)).toBe(false);
  const { result, order } = await run({ init: () => init(location) });
  expect(result).toEqual({ status: 'not_sent', code: 'SESSION_URL_REJECTED' });
  expect(order).toEqual(['POST']);
});

it('요청한 query 를 그대로 돌려준 세션 주소는 허용한다', () => {
  expect(isSessionUrl(`${UPLOAD_ENDPOINT}?${Q}&part=snippet%2Cstatus&notifySubscribers=false`)).toBe(true);
});

it.each<[string, () => Response, string | null]>([
  ['UPLOAD_INCOMPLETE', () => new Response(null, { status: 308, headers: { range: 'bytes=0-9' } }), null],
  ['UPLOAD_REJECTED_OR_UNKNOWN', () => new Response(RAW, { status: 302, headers: { location: 'https://evil.test' } }), null],
  ['UPLOAD_REJECTED_OR_UNKNOWN', () => j(401, { error: RAW }), null],
  ['UPLOAD_REJECTED_OR_UNKNOWN', () => j(403, { error: RAW }), null],
  ['UPLOAD_REJECTED_OR_UNKNOWN', () => j(404, {}), null],
  ['UPLOAD_REJECTED_OR_UNKNOWN', () => j(503, {}), null],
  ['NO_RESPONSE', () => { throw new DOMException(RAW, 'TimeoutError'); }, null],
  ['NO_RESPONSE', () => new Response(RAW, { status: 200 }), null],
  ['BAD_RESPONSE', () => j(200, null), null],
  ['BAD_RESPONSE', () => j(200, { ...resource(), id: RAW }), null],
  ['BAD_RESPONSE', () => j(200, { ...resource(), error: { message: RAW } }), ID],
  ['CHANNEL_MISMATCH', () => j(200, resource({}, { channelId: 'UCother' })), ID],
  ['CHANNEL_MISMATCH', () => j(200, { id: ID, status: { privacyStatus: 'private' } }), ID],
  ['NOT_PRIVATE', () => j(200, resource({ privacyStatus: 'public' })), ID],
  ['NOT_PRIVATE', () => j(200, resource({ privacyStatus: 'unlisted' })), ID],
  ['NOT_PRIVATE', () => j(200, resource({ privacyStatus: undefined })), ID],
  ['NOT_PRIVATE', () => j(200, resource({ publishAt: '2030-01-01T00:00:00Z' })), ID],
  ['UPLOAD_NOT_ACCEPTED', () => j(200, resource({ uploadStatus: 'rejected' })), ID],
])('전송 뒤 %s 는 성공이 아니며 다시 보내지 않는다', async (code, put, video_id) => {
  const { result, order } = await run({ put });
  expect(result).toEqual({ status: 'uncertain', code, next: 'CHECK_SAME_SESSION', video_id });
  expect(order).toEqual(['POST', 'save', 'PUT']);
});

it('Node fetch 로도 308 을 따라가지 않고 구분하며 전체 길이를 보낸다(내 컴퓨터 안의 모의 서버)', async () => {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    let size = 0;
    req.on('data', (d: Buffer) => { size += d.length; }).on('end', () => {
      seen.push(`${req.method} ${req.headers['content-length']} ${size}`);
      res.writeHead(req.method === 'POST' ? 200 : 308, { location: req.method === 'POST' ? SESSION : '/other' }).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  try {
    const result = await uploadPrivateVideo(GRANT, VIDEO, { fetchFn: (_url, i) => fetch(local, i), saveSession: async () => {} });
    expect(result).toMatchObject({ status: 'uncertain', code: 'UPLOAD_INCOMPLETE' });
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe('PUT 32 32');
  } finally {
    server.close();
  }
});

it('미연동: 배포 함수와 화면 어디에서도 부르지 않는다', () => {
  for (const dir of ['netlify/functions', 'src']) {
    for (const f of readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((n) => /\.tsx?$/.test(n))) {
      expect(readFileSync(`${dir}/${f}`, 'utf8')).not.toMatch(/private-upload|uploadPrivateVideo/);
    }
  }
});
