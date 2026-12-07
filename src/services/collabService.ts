import { requireSupabase } from '../lib/supabase';
import type { CollabSummary, CollabTaskDetail, CollabTaskRow, NewTaskInput, TaskStatus } from '../types/collab';
import { toDataError } from './errors';

/**
 * 공동 작업실 — 관리자 화면 전용 RPC (collab_*).
 * 모든 쓰기는 DB 함수 내부에서 역할 검사 + 감사 로그가 남습니다. 테이블 직접 쓰기 권한은 없습니다.
 * 에이전트 프로토콜(agent_*)은 브라우저에서 호출할 수 없습니다.
 */
async function rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await requireSupabase().rpc(fn, args);
  if (error) throw toDataError(error);
  return data as T;
}

export interface TaskListFilter {
  includeTest: boolean;
  statuses?: TaskStatus[] | null;
  agent?: string | null;
  search?: string | null;
}

export const listCollabTasks = (f: TaskListFilter) =>
  rpc<CollabTaskRow[]>('collab_list_tasks', {
    p_include_test: f.includeTest,
    p_status: f.statuses && f.statuses.length ? f.statuses : null,
    p_agent: f.agent || null,
    p_search: f.search?.trim() || null,
    p_limit: 300,
  });

export const getCollabSummary = (includeTest: boolean) => rpc<CollabSummary>('collab_summary', { p_include_test: includeTest });

export const getCollabTask = (taskId: string) => rpc<CollabTaskDetail>('collab_get_task', { p_task_id: taskId });

export const createCollabTask = (t: NewTaskInput) =>
  rpc<{ task_id: string; status: TaskStatus }>('collab_create_task', {
    p_title: t.title,
    p_task_type: t.taskType,
    p_instruction: t.instruction,
    p_assign_to: t.assignTo,
    p_priority: t.priority,
    p_is_test: t.isTest,
    p_requires_approval: t.requiresApproval,
    p_max_attempts: t.maxAttempts,
  });

export const updateCollabTask = (taskId: string, changes: { priority?: number; assignTo?: string | null; unassign?: boolean }, reason: string) =>
  rpc<{ changed: boolean; status?: TaskStatus }>('collab_update_task', {
    p_task_id: taskId,
    p_priority: changes.priority ?? null,
    p_assign_to: changes.assignTo ?? null,
    p_unassign: changes.unassign ?? false,
    p_reason: reason || null,
  });

export type AdminMessageType = 'instruction' | 'feedback' | 'answer' | 'note';
export const postCollabMessage = (taskId: string, type: AdminMessageType, body: string, toAgent: string | null, replyTo: string | null) =>
  rpc<{ message_id: string }>('collab_post_message', {
    p_task_id: taskId,
    p_type: type,
    p_body: body,
    p_to_agent: toAgent,
    p_reply_to: replyTo,
  });

export type ApprovalDecision = 'approved' | 'changes_requested' | 'rejected';
export const decideApproval = (taskId: string, decision: ApprovalDecision, comment: string, rating: number | null) =>
  rpc<{ status: TaskStatus }>('collab_decide_approval', {
    p_task_id: taskId,
    p_decision: decision,
    p_comment: comment || null,
    p_rating: rating,
  });

export const setTaskHold = (taskId: string, hold: boolean, reason: string) =>
  rpc<{ status: TaskStatus }>('collab_set_hold', { p_task_id: taskId, p_hold: hold, p_reason: reason || null });

export const retryTask = (taskId: string, reason: string) =>
  rpc<{ status: TaskStatus }>('collab_retry_task', { p_task_id: taskId, p_reason: reason || null });

export const cancelTask = (taskId: string, reason: string) =>
  rpc<{ status: TaskStatus }>('collab_cancel_task', { p_task_id: taskId, p_reason: reason });

export const setAgentEnabled = (agent: string, enabled: boolean) =>
  rpc<{ is_enabled: boolean }>('collab_set_agent_enabled', { p_agent: agent, p_enabled: enabled });
