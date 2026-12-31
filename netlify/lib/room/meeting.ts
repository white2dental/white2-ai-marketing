/**
 * AI 단톡방 회의 진행 (docs/AI_ROOM.md). 관리자 말 1건 → 아래 순서로 정확히 4번 말하고 끝난다(AI 끼리 무한 대화 없음).
 * 모의 회의는 정해진 문장만 쓴다. 실제 회의(automation.ai_room 이 켜진 때 시작된 회의)는 발언마다 예산 예약 → 호출 1회 → 정산을 거친다.
 * 실제 회의가 막히면 모의 답으로 바꾸지 않고 이유를 남기고 멈춘다.
 */
import { estimateInputTokens, type Rpc } from '../worker/engine.ts';
import type { Provider } from '../worker/providers.ts';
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
  plan: '실제 회의에서는 여기에 GPT 의 기획, 제안, 개선안이 나옵니다. Gemini, 비판과 수정안을 부탁합니다.',
  critique: '실제 회의에서는 여기에 Gemini 의 비판, 제안, 수정안이 나옵니다. Claude, 보완을 부탁합니다.',
  improve: '실제 회의에서는 여기에 Claude 의 보완, 제안, 의료광고 점검이 나옵니다. GPT, 결론을 정리해 주세요.',
  conclusion: '실제 회의에서는 여기에 회의 결론과 다음 할 일이 나옵니다. 지금은 화면과 진행 순서만 확인하는 단계입니다.',
};

/** 모의 발언: 정해진 문장. 안건을 분석한 결과처럼 보이는 내용은 만들지 않는다 */
export const mockSpeak: Speak = async (step, messages) => {
  const topic = messages.findLast((m) => m.speaker === 'owner')?.body.replace(/\s+/g, ' ') ?? '';
  return `[모의 응답] 안건 “${topic.length > 40 ? `${topic.slice(0, 40)}…` : topic}”\n${MOCK_TEXT[step.kind]}`;
};

const NAME: Record<RoomMessage['speaker'], string> = { owner: '원장', gpt: 'GPT', gemini: 'Gemini', claude: 'Claude' };
const PLATFORM: Record<Speaker, string> = { gpt: 'openai', gemini: 'google', claude: 'anthropic' };
const TASK: Record<Step['kind'], string> = {
  plan: '원장의 말을 바탕으로 ①기획(누구에게, 무엇을, 어떤 형식으로) ②추가 제안 ③지난 안이나 흔한 방식보다 나아진 개선안을 내십시오.',
  critique: '앞의 안에서 실제로 문제가 되는 약점을 근거와 함께 비판하고, 새 제안과 바로 쓸 수 있는 수정안을 내십시오. 문제가 없는 부분을 억지로 비판하지 마십시오.',
  improve: '앞의 안과 비판을 검토해 빠진 점을 보완하고 추가 제안을 하십시오. 의료광고에서 문제가 될 표현(효과 보장, 단정, 비교, 과장)을 찾아 고친 문장을 내십시오.',
  conclusion: '회의를 끝내는 결론을 내십시오. 채택한 안, 받아들이지 않은 의견과 이유, 다음에 할 일을 정리하십시오. 원장이 정해야 할 것이 있으면 하나만 물으십시오.',
};
const CALL_TIMEOUT_MS = 90_000;
const MAX_TALK_CHARS = 12_000;

export function buildRoomPrompt(step: Step, messages: RoomMessage[]): { system: string; prompt: string } {
  const talk = messages.map((m) => `[${NAME[m.speaker]}] ${m.body}`).join('\n\n');
  const directive = messages.findLast((m) => m.speaker === 'owner')?.body ?? '';
  return {
    system: `당신은 치과 마케팅 회의에 참여한 ${NAME[step.speaker]}입니다. 원장, GPT, Gemini, Claude 가 한 방에서 회의합니다. ` +
      '한국어 존댓말로, 전문 용어 없이 600자 안팎으로 본인 의견만 말하십시오. 다른 참여자의 말을 지어내지 마십시오. ' +
      '확인하지 않은 통계·가격·후기·병원 정보를 사실처럼 쓰지 말고, 필요하면 확인이 필요하다고 밝히십시오. 환자 개인정보를 만들거나 추정하지 마십시오.',
    // 오래된 말부터 잘라낸다. 원장의 이번 말은 항상 남긴다
    prompt: `# 회의 내용\n${talk.slice(-MAX_TALK_CHARS)}\n\n# 원장이 이번에 한 말\n${directive}\n\n# 이번 차례에 할 일\n${TASK[step.kind]}`,
  };
}

/** 화면에 남길 정해진 코드 */
class TurnError extends Error {
  constructor(readonly code: string) { super(code); }
}

/** 실제 발언 1번. 예산 예약이 거부되면 호출하지 않는다 */
async function liveSpeak(step: Step, messages: RoomMessage[], at: { roomId: string; lease: string; turn: number }, rpc: Rpc, provider: MeetingDeps['provider']): Promise<string> {
  const ai = provider?.(PLATFORM[step.speaker]);
  if (!ai) throw new TurnError('KEY_MISSING');
  const { system, prompt } = buildRoomPrompt(step, messages);
  const held = await rpc.call<{ ok: boolean; error?: string; reservation_id: string; platform: string; model: string; max_output_tokens: number }>('svc_room_reserve', {
    p_room_id: at.roomId, p_lease: at.lease, p_turn: at.turn, p_speaker: step.speaker, p_input_tokens: estimateInputTokens(system, prompt),
  });
  if (!held.ok) throw new TurnError(held.error ?? 'BUDGET_DENIED');
  const settle = (outcome: string, usage: { inputTokens: number; outputTokens: number } | undefined, requestId: string | null, code: string | null) =>
    rpc.call<string>('svc_room_settle', {
      p_reservation_id: held.reservation_id, p_outcome: outcome, p_input_tokens: usage?.inputTokens ?? null, p_output_tokens: usage?.outputTokens ?? null,
      p_request_id: requestId, p_error_code: code,
    });
  if (held.platform !== PLATFORM[step.speaker]) {
    await settle('released', undefined, null, 'PLATFORM_MISMATCH');
    throw new TurnError('MODEL_NOT_CONFIGURED');
  }
  const a = await ai.complete({ model: held.model, system, prompt, maxOutputTokens: held.max_output_tokens, timeoutMs: CALL_TIMEOUT_MS });
  if (!a.ok) {
    await settle(a.usage ? 'committed' : 'uncertain', a.usage, a.requestId, a.code);
    throw new TurnError(a.code);
  }
  if (await settle('committed', a.usage, a.requestId, null) !== 'committed') throw new TurnError('BILLING_UNCERTAIN');
  const text = a.text.trim();
  return a.incomplete || text.length > 7900 ? `${text.slice(0, 7900)}\n(길이 제한으로 뒷부분이 잘렸습니다)` : text;
}

/** speak = 모의 발언, provider = 실제 AI 연결(키가 없으면 null) */
export interface MeetingDeps { rpc: Rpc; speak: Speak; provider?: (platform: string) => Provider | null; pause?: () => Promise<void> }

/** 진행권을 얻은 1개 실행만 회의를 진행한다. 끊겼던 회의는 끝난 발언 다음부터 이어진다 */
export async function runMeeting(roomId: string, { rpc, speak, provider, pause }: MeetingDeps): Promise<'done' | 'not_started' | 'stopped' | 'failed'> {
  const begun = await rpc.call<{ lease: string; turn: number; live?: boolean; messages: RoomMessage[] } | null>('svc_room_begin', { p_room_id: roomId });
  if (!begun) return 'not_started';
  const { lease, live, messages } = begun;
  const round = messages[messages.length - 1].round;
  try {
    for (let i = begun.turn; i < PLAN.length; i++) {
      if (!live) await pause?.();
      const body = live ? await liveSpeak(PLAN[i], messages, { roomId, lease, turn: i + 1 }, rpc, provider) : await speak(PLAN[i], messages);
      const kept = await rpc.call<boolean>('svc_room_say', {
        p_room_id: roomId, p_lease: lease, p_turn: i + 1, p_speaker: PLAN[i].speaker, p_kind: PLAN[i].kind, p_body: body, p_next: PLAN[i + 1]?.speaker ?? null,
      });
      if (!kept) return 'stopped';
      messages.push({ round, ...PLAN[i], body });
    }
    return 'done';
  } catch (e) {
    // 화면에는 정해진 코드만 남긴다. 이 기록도 실패하면 진행권이 2분 뒤 만료되어 이어하기가 가능하다
    await rpc.call('svc_room_fail', { p_room_id: roomId, p_lease: lease, p_code: e instanceof TurnError ? e.code : 'TURN_FAILED' }).catch(() => undefined);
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
