/** TikTok 초안 전송 코어 — 주입한 모의 fetch 만 쓰며 실제 TikTok 을 호출하지 않는다. 값은 전부 가상. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fetchDraftStatus, isUploadUrl, MAX_VIDEO_BYTES, MIN_VIDEO_BYTES, sendDraft } from '../netlify/lib/tiktok/draft-upload';

const INIT = 'https://open.tiktokapis.com/v2/post/publish/inbox/video/init/';
const STATUS = 'https://open.tiktokapis.com/v2/post/publish/status/fetch/';
const URL_OK = 'https://open-upload.tiktokapis.com/video/?upload_id=67890&upload_token=ut-FAKE';
const PID = 'v_inbox_file~v2.123456789';
const GRANT = { accessToken: 'at-FAKE', scope: 'user.info.basic,video.upload', verifiedOpenId: 'oid-FAKE', approvedOpenId: 'oid-FAKE' };
const u32 = (...n: number[]) => n.flatMap((x) => [x >>> 24, (x >>> 16) & 255, (x >>> 8) & 255, x & 255]);
const cc = (s: string) => [...s].map((c) => c.charCodeAt(0));
const box = (type: string, ...body: number[][]) => { const b = body.flat(); return [...u32(b.length + 8), ...cc(type), ...b]; };
/** ftyp + moov(트랙 1개, 표본 2개) + mdat. 구조만 맞춘 가상 영상이며 over 로 한 곳씩 망가뜨린다 */
const mp4 = (size = MIN_VIDEO_BYTES, over: { brand?: string; handler?: string; codec?: string; samples?: number[]; chunk?: number; co64?: boolean; media?: number } = {}) => {
  const { brand = 'isom', handler = 'vide', codec = 'avc1', samples = [16, 16], co64 = false, media = 1 } = over;
  const ftyp = box('ftyp', cc(brand), u32(0), cc('isom'));
  const moov = (at: number) => box('moov', box('trak', box('mdia', box('hdlr', u32(0, 0), cc(handler), u32(0, 0, 0)), box('minf', box('stbl',
    box('stsd', u32(0, 1), box(codec, u32(0, 1))), box('stsz', u32(0, 0, samples.length, ...samples)),
    co64 ? box('co64', u32(0, 1, 0, at)) : box('stco', u32(0, 1, at)))))));
  const head = ftyp.length + moov(0).length;
  const b = new Uint8Array(size);
  b.set([...ftyp, ...moov(over.chunk ?? head + 8), ...u32(size - head), ...cc('mdat'), ...Array<number>(32).fill(media)]);
  return b;
};
const ftypOnly = (rest: number[] = []) => { const b = new Uint8Array(MIN_VIDEO_BYTES); b.set([...box('ftyp', cc('isom'), u32(0), cc('isom')), ...rest]); return b; };
const VIDEO = { bytes: mp4(), patientFree: true };
const ok = (data: unknown) => Response.json({ data, error: { code: 'ok', message: '', log_id: 'log-FAKE' } });
const err = (status: number, code: string) => Response.json({ error: { code, message: 'raw-FAKE at-FAKE' } }, { status });
const initOk = (over = {}) => ok({ publish_id: PID, upload_url: URL_OK, ...over });

let calls: { url: string; init: RequestInit }[];
let saved: string[];
const spies = (['log', 'info', 'warn', 'error'] as const).map((m) => [m, vi.fn()] as const);
const mock = (...replies: (Response | Error)[]) => (async (url: string, init: RequestInit) => {
  calls.push({ url, init });
  const r = replies.shift();
  if (!r) throw new Error('예상하지 못한 추가 호출');
  if (r instanceof Error) throw r;
  return r;
}) as unknown as typeof fetch;
const send = (...replies: (Response | Error)[]) =>
  sendDraft(GRANT, VIDEO, { fetchFn: mock(...replies), savePublishId: async (id) => { expect(calls).toHaveLength(1); saved.push(id); } });
const status = (reply: Response | Error) => fetchDraftStatus(GRANT, PID, mock(reply));

beforeEach(() => { calls = []; saved = []; for (const [m, f] of spies) vi.spyOn(console, m).mockImplementation(f); });
afterEach(() => { for (const [, f] of spies) expect(f).not.toHaveBeenCalled(); vi.restoreAllMocks(); });

it('성공: 생성 1회 → publish_id 저장 → PUT 1회, 201 은 파일 전송으로만 분류', async () => {
  expect(await send(initOk(), new Response(null, { status: 201 }))).toEqual({ status: 'file_sent', code: 'CHECK_STATUS', publish_id: PID });
  expect(saved).toEqual([PID]);
  expect(calls.map((c) => [c.init.method, c.url, c.init.redirect])).toEqual([['POST', INIT, 'manual'], ['PUT', URL_OK, 'manual']]);
  const n = MIN_VIDEO_BYTES;
  expect(JSON.parse(String(calls[0].init.body))).toEqual({ source_info: { source: 'FILE_UPLOAD', video_size: n, chunk_size: n, total_chunk_count: 1 } });
  expect(new Headers(calls[0].init.headers).get('authorization')).toBe('Bearer at-FAKE');
  // 헤더 전체 비교 = PUT 에 Bearer 토큰 없음
  expect(calls[1].init.headers).toEqual({ 'content-type': 'video/mp4', 'content-length': `${n}`, 'content-range': `bytes 0-${n - 1}/${n}` });
  expect(calls[1].init.body).toBe(VIDEO.bytes);
});

it.each([
  ['TOKEN_MISSING', { accessToken: '' }, {}],
  ['SCOPE_MISSING', { scope: 'user.info.basic' }, {}],
  ['SCOPE_EXCESS', { scope: 'video.upload,video.publish' }, {}],
  ['ACCOUNT_NOT_VERIFIED', { verifiedOpenId: 'oid-OTHER' }, {}],
  ['ACCOUNT_NOT_VERIFIED', { verifiedOpenId: '', approvedOpenId: '' }, {}],
  ['PATIENT_CHECK_MISSING', {}, { patientFree: false }],
  ['VIDEO_SIZE', {}, { bytes: mp4(MIN_VIDEO_BYTES - 1) }],
  ['VIDEO_SIZE', {}, { bytes: mp4(MAX_VIDEO_BYTES + 1) }],
  ['NOT_MP4', {}, { bytes: new Uint8Array(MIN_VIDEO_BYTES) }],
  ['NOT_MP4', {}, { bytes: ftypOnly() }], // ftyp 뒤가 0 뿐
  ['NOT_MP4', {}, { bytes: ftypOnly([...u32(MIN_VIDEO_BYTES - 20), ...cc('mdat')]) }], // moov 없음
  ['NOT_MP4', {}, { bytes: mp4(MIN_VIDEO_BYTES + 10).subarray(0, MIN_VIDEO_BYTES) }], // 잘린 파일
  ['NOT_MP4', {}, { bytes: mp4(MIN_VIDEO_BYTES, { brand: 'qt  ' }) }],
  ['NO_VIDEO_TRACK', {}, { bytes: ftypOnly([...box('moov'), ...u32(MIN_VIDEO_BYTES - 28), ...cc('mdat')]) }],
  ['NO_VIDEO_TRACK', {}, { bytes: mp4(MIN_VIDEO_BYTES, { handler: 'soun' }) }],
  ['NO_VIDEO_TRACK', {}, { bytes: mp4(MIN_VIDEO_BYTES, { codec: 'mp4a' }) }],
  ['NO_VIDEO_TRACK', {}, { bytes: mp4(MIN_VIDEO_BYTES, { samples: [] }) }],
  ['NO_VIDEO_TRACK', {}, { bytes: mp4(MIN_VIDEO_BYTES, { samples: [16, MIN_VIDEO_BYTES] }) }], // 표본이 mdat 보다 큼
  ['NO_VIDEO_TRACK', {}, { bytes: mp4(MIN_VIDEO_BYTES, { chunk: 0 }) }], // mdat 밖을 가리킴
  ['NO_VIDEO_TRACK', {}, { bytes: mp4(MIN_VIDEO_BYTES, { media: 0 }) }], // 표본이 0 뿐
])('사전 차단 %s: 요청 0회', async (code, grant, video) => {
  const r = await sendDraft({ ...GRANT, ...grant }, { ...VIDEO, ...video }, { fetchFn: mock(), savePublishId: async () => {} });
  expect(r).toEqual({ status: 'blocked', code });
  expect(calls).toHaveLength(0);
});

it('64비트 청크 표와 버퍼 중간에서 시작하는 영상도 받는다', async () => {
  const shifted = new Uint8Array(MIN_VIDEO_BYTES + 5);
  shifted.set(mp4(), 5);
  for (const bytes of [mp4(MAX_VIDEO_BYTES, { co64: true }), shifted.subarray(5)]) {
    calls = [];
    const r = await sendDraft(GRANT, { ...VIDEO, bytes }, { fetchFn: mock(initOk(), new Response(null, { status: 201 })), savePublishId: async () => {} });
    expect(r.status).toBe('file_sent');
  }
});

it.each([
  ['권한 부족', err(401, 'scope_not_authorized'), 'rejected', 'SCOPE_NOT_AUTHORIZED'],
  ['HTTP 200 안의 오류', err(200, 'access_token_invalid'), 'rejected', 'TOKEN_INVALID'],
  ['모르는 4xx 코드는 옮기지 않음', err(403, 'raw-FAKE'), 'rejected', 'INIT_REJECTED'],
  ['5xx', err(500, 'invalid_params'), 'uncertain', 'INIT_UNCLEAR'],
  ['408', err(408, 'x'), 'uncertain', 'INIT_UNCLEAR'],
  ['본문이 JSON 아님', new Response('raw-FAKE'), 'uncertain', 'INIT_UNCLEAR'],
  ['공식 표기 invalid_param', err(400, 'invalid_param'), 'rejected', 'INVALID_PARAMS'],
  ['알려진 오류 코드가 든 307', err(307, 'scope_not_authorized'), 'uncertain', 'INIT_REDIRECTED'],
  ['알려진 오류 코드가 든 302', err(302, 'access_token_invalid'), 'uncertain', 'INIT_REDIRECTED'],
  ['redirect', new Response(null, { status: 307, headers: { location: URL_OK } }), 'uncertain', 'INIT_REDIRECTED'],
  ['응답 없음', new Error('raw-FAKE at-FAKE'), 'uncertain', 'INIT_NO_RESPONSE'],
  ['publish_id 이상', initOk({ publish_id: 'a b' }), 'uncertain', 'PUBLISH_ID_MALFORMED'],
])('생성 실패(%s): 1회만 호출, PUT 없음', async (_n, reply, state, code) => {
  expect(await send(reply)).toEqual({ status: state, code, ...(state === 'uncertain' ? { publish_id: null } : {}) });
  expect(calls).toHaveLength(1);
  expect(saved).toEqual([]);
});

it.each([
  undefined, URL_OK.replace('https', 'http'), URL_OK.replace('.com/', '.com.evil.test/'), URL_OK.replace('open-upload', 'upload.us'),
  URL_OK.replace('open-upload', 'u@open-upload'), URL_OK.replace('.com/', '.com:8443/'), URL_OK.replace('/video/', '/video/../x/'),
  `${URL_OK}#x`, `${URL_OK}\n`, `${URL_OK}&upload_id=2`, URL_OK.replace('&upload_token=ut-FAKE', ''), URL_OK + 'x'.repeat(256),
])('비정상 업로드 주소 거부: %s', async (upload_url) => {
  expect(isUploadUrl(upload_url)).toBe(false);
  expect(await send(initOk({ upload_url }))).toEqual({ status: 'not_sent', code: 'UPLOAD_URL_REJECTED', publish_id: PID });
  expect(calls).toHaveLength(1);
});

it('publish_id 를 저장하지 못하면 파일을 보내지 않는다', async () => {
  const r = await sendDraft(GRANT, VIDEO, { fetchFn: mock(initOk()), savePublishId: async () => { throw new Error('raw-FAKE'); } });
  expect(r).toEqual({ status: 'not_sent', code: 'PUBLISH_ID_NOT_SAVED', publish_id: PID });
  expect(calls).toHaveLength(1);
});

it.each([
  ['UPLOAD_NO_RESPONSE', new Error(`raw-FAKE ${URL_OK}`)],
  ['UPLOAD_INCOMPLETE', new Response(null, { status: 206 })],
  ['UPLOAD_REDIRECTED', new Response(null, { status: 307, headers: { location: 'https://evil.test/' } })],
  ['UPLOAD_NOT_CONFIRMED', new Response('raw-FAKE', { status: 200 })],
  ['UPLOAD_NOT_CONFIRMED', new Response('raw-FAKE', { status: 403 })],
  ['UPLOAD_NOT_CONFIRMED', new Response('raw-FAKE', { status: 503 })],
])('전송 불확실 %s: 다시 보내지 않고 기존 publish_id 를 돌려준다', async (code, reply) => {
  expect(await send(initOk(), reply)).toEqual({ status: 'uncertain', code, publish_id: PID });
  expect(calls).toHaveLength(2);
});

it.each([
  ['PROCESSING_UPLOAD', { status: 'processing' }],
  ['SEND_TO_USER_INBOX', { status: 'in_inbox' }],
  ['PUBLISH_COMPLETE', { status: 'published_by_user' }],
  ['PROCESSING_DOWNLOAD', { status: 'unknown', code: 'STATUS_UNEXPECTED' }],
])('상태 조회 %s', async (s, expected) => {
  expect(await status(ok({ status: s }))).toEqual(expected);
  expect(calls.map((c) => [c.url, c.init.method, c.init.body])).toEqual([[STATUS, 'POST', JSON.stringify({ publish_id: PID })]]);
});

it('상태 조회: 실패 사유는 정해진 값만, 조회 실패는 전송 실패와 구분', async () => {
  expect(await status(ok({ status: 'FAILED', fail_reason: 'duration_check_failed' }))).toEqual({ status: 'failed', code: 'DURATION_CHECK_FAILED' });
  expect(await status(ok({ status: 'FAILED', fail_reason: 'raw-FAKE' }))).toEqual({ status: 'failed', code: 'OTHER' });
  expect(await status(err(400, 'invalid_publish_id'))).toEqual({ status: 'unknown', code: 'PUBLISH_ID_INVALID' });
  expect(await status(err(500, 'raw-FAKE'))).toEqual({ status: 'unknown', code: 'STATUS_UNAVAILABLE' });
  expect(await status(new Error('raw-FAKE'))).toEqual({ status: 'unknown', code: 'STATUS_NO_RESPONSE' });
  calls = [];
  expect(await fetchDraftStatus({ ...GRANT, scope: 'user.info.basic' }, PID, mock())).toEqual({ status: 'unknown', code: 'SCOPE_MISSING' });
  expect(await fetchDraftStatus(GRANT, '../x', mock())).toEqual({ status: 'unknown', code: 'PUBLISH_ID_MALFORMED' });
  expect(calls).toHaveLength(0);
});
