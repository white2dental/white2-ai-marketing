/**
 * AI 단톡방 회의 진행 (docs/AI_ROOM.md). 관리자 말 1건 → 아래 순서로 정확히 4번 말하고 끝난다(AI 끼리 무한 대화 없음).
 * 1단계는 모의 응답만 쓴다. 실제 AI 는 예산 예약·정산과 함께 2단계에서 연결한다.
 */
import type { Rpc } from '../worker/engine.ts';
import { bearer, verifyAdmin } from '../worker/server.ts';

export type Speaker = 'gpt' | 'claude' | 'gemini';
export interface Step { speaker: Speaker; kind: 'plan' | 'critique' | 'improve' | 'conclusion' }
export interface RoomMessage { round: number; speaker: Speaker | 'owner'; kind: string; body: string }
export type Speak = (step: Step, messages: RoomMessage[]) => Promise<string>;

export const PLAN: readonly Step[] = [
  { speaker: 'gpt', kind: 'plan' },
  { speaker: 'gemini', kind: 'critique' },
  { speaker: 'claude', kind: 'improve' },
  { speaker: 'gpt', kind: 'conclusion' },
];

const MOCK_TEXT: Record<Step['kind'], string> = {
  plan: '실제 연결 후에는 여기에 GPT 팀장의 실행안이 나옵니다. Gemini, 약점을 짚어 주세요.',
  critique: '실제 연결 후에는 여기에 GPT 안의 약점과 반론이 나옵니다. Claude, 보완안을 부탁합니다.',
  improve: '실제 연결 후에는 여기에 Gemini 지적을 반영한 보완안과 의료광고 점검이 나옵니다. GPT, 결론을 정리해 주세요.',
  conclusion: '실제 연결 후에는 여기에 회의 결론과 다음 할 일이 나옵니다. 지금은 화면과 진행 순서만 확인하는 단계입니다.',
};

/** 모의 발언: 정해진 문장. 안건을 분석한 결과처럼 보이는 내용은 만들지 않는다 */
export const mockSpeak: Speak = async (step, messages) => {
  const topic = messages.findLast((m) => m.speaker === 'owner')?.body.replace(/\s+/g, ' ') ?? '';
  return `[모의 응답] 안건 “${topic.length > 40 ? `${topic.slice(0, 40)}…` : topic}”\n${MOCK_TEXT[step.kind]}`;
};

export interface MeetingDeps { rpc: Rpc; speak: Speak; pause?: () => Promise<void> }

/** 진행권을 얻은 1개 실행만 회의를 진행한다. 끊겼던 회의는 끝난 발언 다음부터 이어진다 */
export async function runMeeting(roomId: string, { rpc, speak, pause }: MeetingDeps): Promise<'done' | 'not_started' | 'stopped' | 'failed'> {
  const begun = await rpc.call<{ lease: string; turn: number; messages: RoomMessage[] } | null>('svc_room_begin', { p_room_id: roomId });
  if (!begun) return 'not_started';
  const { lease, messages } = begun;
  const round = messages[messages.length - 1].round;
  try {
    for (let i = begun.turn; i < PLAN.length; i++) {
      await pause?.();
      const body = await speak(PLAN[i], messages);
      const kept = await rpc.call<boolean>('svc_room_say', {
        p_room_id: roomId, p_lease: lease, p_turn: i + 1, p_speaker: PLAN[i].speaker, p_kind: PLAN[i].kind, p_body: body, p_next: PLAN[i + 1]?.speaker ?? null,
      });
      if (!kept) return 'stopped';
      messages.push({ round, ...PLAN[i], body });
    }
    return 'done';
  } catch (e) {
    // 화면에는 정해진 코드만 남긴다. 이 기록도 실패하면 진행권이 2분 뒤 만료되어 이어하기가 가능하다
    await rpc.call('svc_room_fail', { p_room_id: roomId, p_lease: lease, p_code: 'TURN_FAILED' }).catch(() => undefined);
    console.error(`[ai-room] 회의 중단: ${e instanceof Error ? e.message.slice(0, 200) : 'unknown'}`);
    return 'failed';
  }
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** 백그라운드 요청 처리. 응답은 플랫폼이 먼저 202 로 보내므로 결과는 DB 상태로만 알린다 */
export async function handleRoomRun(req: Request, rpc: Rpc | null, deps: Omit<MeetingDeps, 'rpc'>, fetchFn: typeof fetch = fetch): Promise<string> {
  if (req.method !== 'POST') return 'method_not_allowed';
  if (!rpc) return 'NOT_CONFIGURED';
  const token = bearer(req);
  if (!token) return 'unauthorized';
  const roomId = ((await req.json().catch(() => null)) as { room_id?: unknown } | null)?.room_id;
  if (typeof roomId !== 'string' || !UUID.test(roomId)) return 'invalid_room';
  const user = await verifyAdmin(token, fetchFn);
  if (user === 'unreachable') return 'AUTH_UNREACHABLE';
  if (!user || !['editor', 'admin', 'owner'].includes(user.role)) return 'forbidden';
  return runMeeting(roomId, { rpc, ...deps });
}
