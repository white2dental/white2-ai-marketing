import type { BadgeTone } from '../../components/ui/badgeTone';
import type { CollabMessage, CollabTaskInfo, MessageType, TaskStatus } from '../../types/collab';

export const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  queued: '대기(미배정)',
  assigned: '배정됨·실행 대기',
  in_progress: '실행 중',
  review: '검수 대기',
  awaiting_approval: '관리자 승인 대기',
  on_hold: '보류',
  done: '완료',
  failed: '실패',
  cancelled: '취소',
};

export const MESSAGE_TYPE_LABELS: Record<MessageType, string> = {
  instruction: '지시',
  result: '결과',
  feedback: '검수 의견',
  question: '질문',
  answer: '답변',
  note: '메모',
  system: '시스템',
};

export const PRIORITY_LABELS: Record<number, string> = { 1: '1 긴급', 2: '2 높음', 3: '3 보통', 4: '4 낮음', 5: '5 여유' };

export const CHANNEL_LABELS: Record<string, string> = {
  supabase_mcp: 'Supabase 연동(MCP) — 수동 세션',
  agent_api: 'Supabase 연동(에이전트 함수)',
  admin_ui: '관리자 화면',
  server_worker: '서버 워커',
  worker_mock: '워커 — 모의(비용 없음)',
  worker_live: '워커 — 실제 AI 호출',
  github_action: 'GitHub Actions',
  manual: '수동',
};

export function taskStatusTone(s: TaskStatus): BadgeTone {
  switch (s) {
    case 'done':
      return 'good';
    case 'in_progress':
      return 'info';
    case 'awaiting_approval':
      return 'warning';
    case 'review':
      return 'info';
    case 'failed':
      return 'critical';
    case 'on_hold':
      return 'serious';
    case 'cancelled':
      return 'offline';
    default:
      return 'neutral';
  }
}

/** 상태별 고정 색상 (그래프). 순서·색은 상태 수와 무관하게 고정 */
export const TASK_STATUS_COLOR: Record<TaskStatus, string> = {
  queued: '#b0b0b0',
  assigned: '#8a8a8a',
  in_progress: '#257de0',
  review: '#6a4ce2',
  awaiting_approval: '#f2a600',
  on_hold: '#f47230',
  done: '#008a17',
  failed: '#ec4647',
  cancelled: '#d0d0d0',
};

export type Role = 'viewer' | 'editor' | 'admin' | 'owner';
const RANK: Record<Role, number> = { viewer: 10, editor: 20, admin: 30, owner: 40 };
const atLeast = (role: Role | null | undefined, min: Role) => !!role && RANK[role] >= RANK[min];

export type TaskAction = 'approve' | 'request_changes' | 'reject' | 'hold' | 'resume' | 'retry' | 'cancel' | 'reassign' | 'priority' | 'message';

/**
 * 상태·역할별 가능한 관리자 동작 (화면 버튼 표시용).
 * 최종 판단은 DB 함수가 다시 검사합니다.
 */
export function allowedActions(status: TaskStatus, role: Role | null | undefined): Set<TaskAction> {
  const a = new Set<TaskAction>();
  const finished = status === 'done' || status === 'cancelled';
  if (atLeast(role, 'editor')) {
    a.add('message');
    if (!finished) a.add('priority');
    if (!finished && status !== 'in_progress') a.add('reassign');
  }
  if (atLeast(role, 'admin')) {
    if (status === 'awaiting_approval') {
      a.add('approve');
      a.add('request_changes');
      a.add('reject');
    }
    if (status === 'on_hold') a.add('resume');
    else if (!finished) a.add('hold');
    if (status === 'failed' || status === 'cancelled') a.add('retry');
    if (!finished) a.add('cancel');
  }
  return a;
}

export interface ThreadItem {
  message: CollabMessage;
  replies: CollabMessage[];
}

/** 답변(reply_to_id)을 질문 아래로 묶은 타임라인. 원본 순서 유지, 고아 답변은 최상위에 표시 */
export function buildThread(messages: CollabMessage[]): ThreadItem[] {
  const byId = new Map(messages.map((m) => [m.id, m]));
  const replies = new Map<string, CollabMessage[]>();
  const top: CollabMessage[] = [];
  for (const m of messages) {
    if (m.reply_to_id && byId.has(m.reply_to_id)) {
      const list = replies.get(m.reply_to_id) ?? [];
      list.push(m);
      replies.set(m.reply_to_id, list);
    } else {
      top.push(m);
    }
  }
  return top.map((m) => ({ message: m, replies: replies.get(m.id) ?? [] }));
}

export function actorLabel(m: Pick<CollabMessage, 'from_actor' | 'from_agent_name' | 'from_agent'>): string {
  if (m.from_actor === 'agent') return m.from_agent_name ?? m.from_agent ?? '에이전트';
  if (m.from_actor === 'user') return '관리자';
  return '시스템';
}

/** 에이전트 코드 → 표시 성격 (색상 구분용; GPT / Claude / 기타) */
export function agentKind(code: string | null | undefined): 'gpt' | 'claude' | 'other' {
  if (!code) return 'other';
  if (code.startsWith('gpt')) return 'gpt';
  if (code.startsWith('claude')) return 'claude';
  return 'other';
}

/** 잠금(lease) 상태: 실행 중 작업의 남은 시간 */
export function leaseState(task: Pick<CollabTaskInfo, 'status' | 'lock_expires_at'>, now: Date = new Date()):
  | { kind: 'none' }
  | { kind: 'active'; minutesLeft: number }
  | { kind: 'expired' } {
  if (task.status !== 'in_progress' || !task.lock_expires_at) return { kind: 'none' };
  const ms = new Date(task.lock_expires_at).getTime() - now.getTime();
  if (ms <= 0) return { kind: 'expired' };
  return { kind: 'active', minutesLeft: Math.ceil(ms / 60_000) };
}

/** heartbeat 경과 시간으로 "최근 접속" 판단. 접속 기록이 없으면 null */
export function heartbeatAge(lastHeartbeatAt: string | null, now: Date = new Date()): number | null {
  if (!lastHeartbeatAt) return null;
  return Math.max(0, Math.round((now.getTime() - new Date(lastHeartbeatAt).getTime()) / 60_000));
}

export function fmtAgo(minutes: number | null): string {
  if (minutes == null) return '기록 없음';
  if (minutes < 1) return '방금';
  if (minutes < 60) return `${minutes}분 전`;
  if (minutes < 60 * 24) return `${Math.floor(minutes / 60)}시간 전`;
  return `${Math.floor(minutes / 1440)}일 전`;
}

const TASK_TYPE_RE = /^[a-z][a-z0-9_]{1,40}$/;

export function validateNewTask(t: { title: string; taskType: string; instruction: string; priority: number; maxAttempts: number | null }): string | null {
  if (!t.title.trim()) return '제목을 입력하십시오.';
  if (t.title.length > 300) return '제목은 300자 이하로 입력하십시오.';
  if (!TASK_TYPE_RE.test(t.taskType)) return '작업 유형은 영문 소문자·숫자·밑줄(예: draft_review)로 입력하십시오.';
  if (!t.instruction.trim()) return '지시 내용을 입력하십시오.';
  if (t.instruction.length > 50_000) return '지시 내용은 50,000자 이하로 입력하십시오.';
  if (!Number.isInteger(t.priority) || t.priority < 1 || t.priority > 5) return '우선순위는 1~5 입니다.';
  if (t.maxAttempts != null && (!Number.isInteger(t.maxAttempts) || t.maxAttempts < 1 || t.maxAttempts > 10))
    return '최대 시도 횟수는 1~10 입니다.';
  return null;
}

/** GPT 내부 개발 승인(approvals.scope='dev_internal'): 사람 결정자가 없고 서버가 고정 문구로 시작하는 의견을 남긴다 */
export function isInternalDevApproval(a: { status: string; decided_by: string | null; comment: string | null }): boolean {
  return a.status === 'approved' && a.decided_by == null && (a.comment ?? '').startsWith('[GPT 내부 개발 승인 · 운영 승인 아님]');
}
