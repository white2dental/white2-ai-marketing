/** AI 단톡방 회의 시작: 로그인 확인(일반 함수) → 서명한 요청 → 회의 진행(백그라운드 함수). 서명 비밀은 정기 실행과 같은 것을 쓴다 */
import { timingSafeEqual } from 'node:crypto';
import type { Rpc } from '../worker/engine.ts';
import type { FetchLike } from '../worker/providers.ts';
import { signTrigger, TRIGGER_MAX_AGE_MS, TRIGGER_SEND_TIMEOUT_MS, validSecret } from '../worker/scheduler.ts';
import { bearer, json, verifyAdmin } from '../worker/server.ts';
import { runMeeting, type MeetingDeps } from './meeting.ts';

export const MEETING_PATH = '/api/ai-room-meeting';
export const ROOM_SIGNATURE_HEADER = 'x-w2-room-signature';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** 용도를 함께 서명해 정기 실행·검수용 서명을 여기에 쓸 수 없게 한다 */
const sign = (secret: string, body: string) => signTrigger(secret, `ai-room:${body}`);

export async function startRoomRun(req: Request, deps: { secret: string | null; fetchFn: FetchLike; now: () => number }): Promise<Response> {
  const token = bearer(req);
  if (!token) return json(401, { error: 'unauthorized' });
  const roomId = ((await req.json().catch(() => null)) as { room_id?: unknown } | null)?.room_id;
  if (typeof roomId !== 'string' || !UUID.test(roomId)) return json(400, { error: 'invalid_room' });
  const user = await verifyAdmin(token, deps.fetchFn);
  if (user === 'unreachable') return json(502, { error: 'AUTH_UNREACHABLE' });
  if (!user) return json(401, { error: 'unauthorized' });
  if (!['editor', 'admin', 'owner'].includes(user.role)) return json(403, { error: 'forbidden' });
  if (!validSecret(deps.secret)) return json(503, { error: 'NOT_CONFIGURED' });
  const body = JSON.stringify({ room_id: roomId, ts: deps.now() });
  try {
    // 요청을 받은 배포가 자기 자신의 회의 함수를 부른다(미리보기가 운영을 부르지 않게)
    const res = await deps.fetchFn(new URL(MEETING_PATH, req.url).toString(), {
      method: 'POST', headers: { 'content-type': 'application/json', [ROOM_SIGNATURE_HEADER]: sign(deps.secret, body) }, body,
      redirect: 'manual', signal: AbortSignal.timeout(TRIGGER_SEND_TIMEOUT_MS),
    });
    return res.status === 202 ? json(202, { ok: true }) : json(502, { error: `TRIGGER_HTTP_${res.status}` });
  } catch {
    return json(502, { error: 'TRIGGER_FAILED' });
  }
}

export async function handleRoomMeeting(req: Request, rpc: Rpc | null, deps: Omit<MeetingDeps, 'rpc'>, secret: string | null, nowMs: number): Promise<string> {
  if (!rpc || !validSecret(secret)) return 'NOT_CONFIGURED';
  const body = (await req.text()).slice(0, 1024);
  const given = Buffer.from(req.headers.get(ROOM_SIGNATURE_HEADER) ?? '');
  const expected = Buffer.from(sign(secret, body));
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return 'BAD_SIGNATURE';
  const p = JSON.parse(body) as { room_id: string; ts: number };
  if (Math.abs(nowMs - p.ts) > TRIGGER_MAX_AGE_MS) return 'STALE';
  return runMeeting(p.room_id, { rpc, ...deps });
}
