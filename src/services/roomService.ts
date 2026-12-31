import { requireSupabase } from '../lib/supabase';
import type { TaskStatus } from '../types/collab';
import { DataError, toDataError } from './errors';

export type RoomSpeaker = 'owner' | 'gpt' | 'claude' | 'gemini';
export interface Room {
  id: string;
  title: string;
  status: 'queued' | 'running' | 'idle' | 'stopped' | 'failed';
  round: number;
  turn: number;
  speaking: Exclude<RoomSpeaker, 'owner'> | null;
  /** 이번 회의가 실제 AI 회의인지 */
  is_live: boolean;
  error_code: string | null;
  updated_at: string;
}
export interface RoomMessage {
  round: number;
  turn: number;
  speaker: RoomSpeaker;
  kind: 'directive' | 'plan' | 'critique' | 'improve' | 'conclusion';
  body: string;
  is_mock: boolean;
  created_at: string;
}

export async function listRooms(): Promise<Room[]> {
  const { data, error } = await requireSupabase().from('ai_rooms')
    .select('id,title,status,round,turn,speaking,is_live,error_code,updated_at').order('updated_at', { ascending: false }).limit(50);
  if (error) throw toDataError(error);
  return data as Room[];
}

export async function listRoomMessages(roomId: string): Promise<RoomMessage[]> {
  const { data, error } = await requireSupabase().from('ai_room_messages')
    .select('round,turn,speaker,kind,body,is_mock,created_at').eq('room_id', roomId).order('round').order('turn');
  if (error) throw toDataError(error);
  return data as RoomMessage[];
}

/** 화면에 보여줄 오류 문장 */
export const roomErrorText = (e: unknown) => (e instanceof DataError && e.kind === 'schema_missing'
  ? 'AI 단톡방 DB(20261231000100_ai_rooms.sql)가 아직 적용되지 않았습니다. docs/AI_ROOM.md 를 참고하십시오.'
  : e instanceof Error ? e.message : String(e));

/** 실제 AI 회의가 켜져 있는지(운영 설정). 다음에 하는 말부터 적용된다 */
export async function isRoomLive(): Promise<boolean> {
  const { data, error } = await requireSupabase().from('system_settings').select('value').eq('key', 'automation.ai_room').limit(1);
  if (error) throw toDataError(error);
  return (data as { value: { enabled?: unknown } }[])[0]?.value.enabled === true;
}

/** 보낸 순간의 설정이 화면에 보인 모드와 다르다. 회의는 만들어지지 않았다 */
export class RoomModeChanged extends DataError {
  constructor() {
    super('invalid', '그사이 실제 회의 설정이 바뀌어 보내지 않았습니다. 안내를 확인하고 다시 보내 주십시오.');
  }
}

/**
 * 관리자 말 저장 → 회의 대기. live 는 화면이 보여준 모드로, 서버 설정과 다르면 거부된다. 진행은 runRoom 이 서버에 맡긴다.
 * works 가 있으면 제작 실행: 회의가 끝까지 성공했을 때 서버가 작업을 등록한다. 없으면 회의만 한다
 */
export async function sendToRoom(body: string, live: boolean, roomId: string | null, works: WorkRequest[] | null = null): Promise<string> {
  const args = { p_body: body, p_live: live, p_room_id: roomId };
  const { data, error } = await (works ? requireSupabase().rpc('room_produce', { ...args, p_works: works }) : requireSupabase().rpc('room_send', args));
  if (error?.message.includes('personal data')) throw new DataError('invalid', '전화번호·주민등록번호·비밀키 형태는 보낼 수 없습니다. 환자 정보는 적지 마십시오.');
  if (error?.message.includes('room mode changed')) throw new RoomModeChanged();
  if (error?.message.includes('room is full')) throw new DataError('invalid', '이 방의 회의가 50회를 넘었습니다. 새 방에서 이어가십시오.');
  if (error) throw workError(error.message) ?? toDataError(error);
  return data as string;
}

export async function stopRoom(roomId: string): Promise<void> {
  const { error } = await requireSupabase().rpc('room_stop', { p_room_id: roomId });
  if (error) throw toDataError(error);
}

/** 서버에 회의 진행을 요청(즉시 202). 창을 닫아도 서버에서 계속된다. 결과는 방 상태로 확인한다 */
export async function runRoom(roomId: string): Promise<void> {
  const token = (await requireSupabase().auth.getSession()).data.session?.access_token;
  if (!token) throw new Error('로그인이 필요합니다.');
  const res = await fetch('/api/ai-room-run', {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ room_id: roomId }),
  });
  if (res.status !== 202) throw new Error(`회의를 시작하지 못했습니다 (HTTP ${res.status}). 잠시 후 이어하기를 누르십시오.`);
}

// ---- 제작 실행: 회의가 끝나면 글쓰기 작업을 등록한다 (20261231120000_ai_room_work.sql) ----

export type WorkAgent = 'gpt-main' | 'gemini-main' | 'claude-main';
export interface WorkOptions {
  enabled: boolean;
  /** 자동 협업 워커가 실제 모드로 켜져 있는지. 꺼져 있으면 등록만 되고 시작되지 않는다 */
  worker_ready: boolean;
  agents: { code: WorkAgent; name: string; blocker: string | null }[];
  types: {
    code: string;
    label: string;
    integrated: boolean;
    agent: WorkAgent | null;
    picked_by: 'default' | 'performance' | null;
    stats: Partial<Record<WorkAgent, { reviews: number; pass_rate: number | null; avg_score: number | null }>> | null;
  }[];
}
/** agent 가 없으면 서버가 설정·성과에 따라 고른다 */
export interface WorkRequest { type: string; agent?: WorkAgent }
export interface RoomWork {
  round: number;
  type: string;
  agent: WorkAgent;
  picked_by: 'user' | 'default' | 'performance';
  status: 'waiting' | 'registered' | 'blocked' | 'cancelled';
  reason: string | null;
  task_id: string | null;
  task_status: TaskStatus | null;
  attempt_count: number | null;
  max_attempts: number | null;
  problem: string | null;
  text: string | null;
  incomplete: boolean;
  review: { agent: string | null; score: number | null; passed: boolean | null; comment: string | null } | null;
}

/** 담당을 맡기지 못하거나 등록이 막힌 이유 (서버 코드 → 문장) */
export const WORK_REASON: Record<string, string> = {
  AGENT_DISABLED: '공동 작업실에서 협업 참여가 꺼져 있습니다',
  MODEL_NOT_CONFIGURED: '모델이나 가격이 설정되지 않았습니다',
  BUDGET_NOT_CONFIGURED: '월 예산이 정해지지 않았습니다',
  TOKEN_NOT_ISSUED: '워커 토큰이 발급되지 않았습니다',
  NO_REVIEWER: '결과를 검수할 다른 AI가 없습니다',
  UNKNOWN_AGENT: '맡길 수 없는 AI입니다',
  WORK_DISABLED: '운영 설정에서 제작 실행이 꺼져 있습니다',
  MEETING_INCOMPLETE: '실제 회의가 끝까지 진행되지 않았습니다',
  BILLING_UNCERTAIN: '회의 중 비용을 확인하지 못한 호출이 있습니다. 자동 실행 관리에서 확인한 뒤 다시 등록하세요',
  SENSITIVE: '지시나 결론에 전화번호 같은 개인정보나 비밀키 형태가 있습니다',
  REGISTER_FAILED: '작업을 등록하는 중 오류가 났습니다',
  STOPPED: '회의를 중지했습니다',
  SUPERSEDED: '새 지시로 바뀌었습니다',
};

const isMissing = (e: unknown) => e instanceof DataError && e.kind === 'schema_missing';
function workError(message: string): DataError | null {
  const blocker = /work agent not ready: \S+ (\w+)/.exec(message)?.[1];
  if (blocker) return new DataError('invalid', `보내지 않았습니다. 고른 AI에게 맡길 수 없습니다: ${WORK_REASON[blocker] ?? blocker}.`);
  if (message.includes('room production is disabled')) return new DataError('invalid', '운영 설정에서 제작 실행이 꺼져 있어 보내지 않았습니다.');
  if (message.includes('work type is not integrated')) return new DataError('invalid', '이미지·영상 제작은 단톡방에 아직 연동되지 않았습니다.');
  return null;
}

/** 제작 실행 선택지. DB 가 아직 적용되지 않았으면 null */
export async function getWorkOptions(): Promise<WorkOptions | null> {
  const { data, error } = await requireSupabase().rpc('room_work_options');
  if (!error) return data as WorkOptions;
  const e = toDataError(error);
  if (isMissing(e)) return null;
  throw e;
}

/** 방에서 맡긴 작업과 결과·검수. DB 가 아직 적용되지 않았으면 빈 목록 */
export async function listRoomWorks(roomId: string): Promise<RoomWork[]> {
  const { data, error } = await requireSupabase().rpc('room_work_list', { p_room_id: roomId });
  if (!error) return data as RoomWork[];
  const e = toDataError(error);
  if (isMissing(e)) return [];
  throw e;
}

/** 막힌 작업을 회의 없이 다시 등록한다. 등록되면 true, 이유가 그대로면 false */
export async function retryRoomWork(roomId: string, w: RoomWork, agent: WorkAgent): Promise<boolean> {
  const { data, error } = await requireSupabase().rpc('room_work_retry', { p_room_id: roomId, p_round: w.round, p_type: w.type, p_agent: agent });
  if (error) throw workError(error.message) ?? toDataError(error);
  return data === 'registered';
}
