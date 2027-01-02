import { requireSupabase } from '../lib/supabase';
import type { TaskStatus } from '../types/collab';
import { DataError, toDataError } from './errors';
import type { LayoutDoc } from '../lib/studio/types';
import { getStudio, kickProduction } from './studioService';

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

/** 회의 결론에서 이어진 제작. ready = 자동 시작이 꺼져 있어 버튼 대기 */
export interface RoomProduction {
  round: number;
  status: 'ready' | 'started' | 'failed';
  campaign_id: string | null;
  error: string | null;
  /** 초안을 보고 요청한 수정 */
  edits: { text: string; at: string }[];
  confirmed_at: string | null;
}

/** null = 아직 DB 에 적용되지 않은 기능(화면에서 숨긴다) */
export async function listRoomProductions(roomId: string): Promise<RoomProduction[] | null> {
  const { data, error } = await requireSupabase().from('ai_room_productions').select('round,status,campaign_id,error,edits,confirmed_at').eq('room_id', roomId);
  if (!error) return data as RoomProduction[];
  const e = toDataError(error);
  if (e.kind === 'schema_missing') return null;
  throw e;
}

export async function produceFromRoom(roomId: string, round: number): Promise<void> {
  const { error } = await requireSupabase().rpc('room_produce', { p_room_id: roomId, p_round: round });
  if (error?.message.includes('already started')) throw new DataError('invalid', '이미 제작을 시작했습니다.');
  if (error) throw toDataError(error);
  await kickProduction();
}

export interface RoomDraftData { body: LayoutDoc | null; post: { caption?: string; hashtags?: string[]; cta?: string } | null }
/** 지금 초안의 카드와 게시글 */
export async function loadDraft(campaignId: string, contentId: string): Promise<RoomDraftData> {
  const [d, p] = await Promise.all([getStudio(contentId), requireSupabase().from('studio_campaigns').select('post').eq('id', campaignId).limit(1)]);
  if (p.error) throw toDataError(p.error);
  return { body: d.versions.find((v) => v.id === d.content.current_version_id)?.body ?? null, post: (p.data as { post: RoomDraftData['post'] }[])[0]?.post ?? null };
}

/** 초안에서 고칠 점을 말하면 그 부분만 다시 만든다 */
export async function reviseDraft(roomId: string, round: number, note: string): Promise<void> {
  const { error } = await requireSupabase().rpc('room_revise', { p_room_id: roomId, p_round: round, p_note: note });
  if (error?.message.includes('personal data')) throw new DataError('invalid', '전화번호·주민등록번호 형태는 보낼 수 없습니다. 환자 정보는 적지 마십시오.');
  if (error?.message.includes('note 2..500')) throw new DataError('invalid', '고칠 점은 2자 이상 500자 이하로 적어 주세요.');
  if (error?.message.includes('being made')) throw new DataError('invalid', '지금 만드는 중입니다. 초안이 올라온 뒤 다시 말씀해 주세요.');
  if (error) throw toDataError(error);
  await kickProduction();
}

export async function confirmDraft(roomId: string, round: number): Promise<void> {
  const { error } = await requireSupabase().rpc('room_confirm', { p_room_id: roomId, p_round: round });
  if (error?.message.includes('not ready')) throw new DataError('invalid', '초안이 바뀌었습니다. 새로고침한 뒤 확인해 주세요.');
  if (error) throw toDataError(error);
}

/** 초안을 그대로 쓰겠다는 짧은 말 */
export const isConfirm = (s: string) => isOkay(s) || /^((이대로\s*)?확정(해줘|해주세요|할게요?)?|이대로\s*(해줘|해주세요|가자|좋아요?)|좋아요?)[\s.!~]*$/.test(s.trim());

/** 결론에 대한 짧은 승낙만. 다른 말이 섞이면 의견으로 보고 다시 회의한다 */
export const isOkay = (s: string) => /^(오케이|오케|오키|ㅇㅋ|ok|okay|승인|(바로\s*)?(제작|진행)\s*(해|해줘|해주세요|하자)|만들어\s*(줘|주세요)?)[\s.!~]*$/i.test(s.trim());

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

/** 관리자 말 저장 → 회의 대기. live 는 화면이 보여준 모드로, 서버 설정과 다르면 거부된다. 진행은 runRoom 이 서버에 맡긴다 */
export async function sendToRoom(body: string, live: boolean, roomId: string | null): Promise<string> {
  const { data, error } = await requireSupabase().rpc('room_send', { p_body: body, p_live: live, p_room_id: roomId });
  if (error?.message.includes('personal data')) throw new DataError('invalid', '전화번호·주민등록번호·비밀키 형태는 보낼 수 없습니다. 환자 정보는 적지 마십시오.');
  if (error?.message.includes('room mode changed')) throw new RoomModeChanged();
  if (error?.message.includes('room is full')) throw new DataError('invalid', '이 방의 회의가 50회를 넘었습니다. 새 방에서 이어가십시오.');
  if (error) throw toDataError(error);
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

// ---- 결론 → 글 제작(분석·전략·긴 글·글 수정). 카드뉴스·게시글은 produceFromRoom (20261231170000_ai_room_work.sql) ----

export type WorkAgent = 'gpt-main' | 'gemini-main' | 'claude-main';
export interface WorkOptions {
  enabled: boolean;
  /** 자동 협업 워커가 실제 모드로 켜져 있는지. 꺼져 있으면 등록만 되고 시작되지 않는다 */
  worker_ready: boolean;
  agents: { code: WorkAgent; name: string; blocker: string | null }[];
  types: {
    code: string;
    label: string;
    agent: WorkAgent;
    picked_by: 'default' | 'performance';
    stats: Partial<Record<WorkAgent, { reviews: number; pass_rate: number | null; avg_score: number | null }>> | null;
  }[];
}
/** agent 가 없으면 서버가 설정·성적에 따라 고른다 */
export interface WorkRequest { type: string; agent?: WorkAgent }
export interface RoomWork {
  round: number;
  type: string;
  agent: WorkAgent;
  picked_by: 'user' | 'default' | 'performance';
  task_id: string | null;
  task_status: TaskStatus | null;
  attempt_count: number | null;
  max_attempts: number | null;
  problem: string | null;
  text: string | null;
  incomplete: boolean;
  review: { agent: string | null; score: number | null; passed: boolean | null; comment: string | null } | null;
}

/** 맡길 수 없는 이유 (서버 코드 → 문장) */
export const WORK_REASON: Record<string, string> = {
  AGENT_DISABLED: '공동 작업실에서 협업 참여가 꺼져 있습니다',
  MODEL_NOT_CONFIGURED: '모델이나 가격이 설정되지 않았습니다',
  BUDGET_NOT_CONFIGURED: '월 예산이 정해지지 않았습니다',
  TOKEN_NOT_ISSUED: '워커 토큰이 발급되지 않았습니다',
  NO_REVIEWER: '결과를 검수할 다른 AI가 없습니다',
  UNKNOWN_AGENT: '맡길 수 없는 AI입니다',
  WORK_DISABLED: '운영 설정에서 글 제작이 꺼져 있습니다',
  NOT_LATEST: '그사이 새 회의가 시작됐습니다. 마지막 결론에서 다시 맡겨 주세요',
  MEETING_INCOMPLETE: '실제 회의가 끝까지 진행되지 않았습니다',
  BILLING_UNCERTAIN: '회의 중 비용을 확인하지 못한 호출이 있습니다. 자동 실행 관리에서 확인한 뒤 다시 맡겨 주세요',
  SENSITIVE: '지시나 결론에 전화번호 같은 개인정보나 비밀키 형태가 있습니다',
  ALREADY: '이미 맡긴 업무입니다',
};

/** 선택지. DB 가 아직 적용되지 않았으면 null */
export async function getWorkOptions(): Promise<WorkOptions | null> {
  const { data, error } = await requireSupabase().rpc('room_work_options');
  if (!error) return data as WorkOptions;
  const e = toDataError(error);
  if (e.kind === 'schema_missing') return null;
  throw e;
}

/** 방에서 맡긴 글과 결과·검수. DB 가 아직 적용되지 않았으면 null */
export async function listRoomWorks(roomId: string): Promise<RoomWork[] | null> {
  const { data, error } = await requireSupabase().rpc('room_work_list', { p_room_id: roomId });
  if (!error) return data as RoomWork[];
  const e = toDataError(error);
  if (e.kind === 'schema_missing') return null;
  throw e;
}

/** 끝난 회의의 결론으로 글을 맡긴다. 하나라도 안 되면 전부 등록되지 않는다 */
export async function startRoomWorks(roomId: string, round: number, works: WorkRequest[]): Promise<void> {
  const { error } = await requireSupabase().rpc('room_work_start', { p_room_id: roomId, p_round: round, p_works: works });
  const code = /room work blocked: (\w+)/.exec(error?.message ?? '')?.[1];
  if (code) throw new DataError('invalid', `맡기지 못했습니다: ${WORK_REASON[code] ?? code}.`);
  if (error) throw toDataError(error);
  await kickProduction();
}
