import type { Json } from './settings';

/** DB enum task_status 와 동일 (변경 금지) */
export type TaskStatus =
  | 'queued'
  | 'assigned'
  | 'in_progress'
  | 'review'
  | 'awaiting_approval'
  | 'on_hold'
  | 'done'
  | 'failed'
  | 'cancelled';

export const TASK_STATUSES: TaskStatus[] = [
  'queued',
  'assigned',
  'in_progress',
  'review',
  'awaiting_approval',
  'on_hold',
  'done',
  'failed',
  'cancelled',
];

export type RunStatus = 'running' | 'succeeded' | 'failed' | 'cancelled' | 'timeout';
export type MessageType = 'instruction' | 'result' | 'feedback' | 'question' | 'answer' | 'note' | 'system';
export type ActorType = 'user' | 'agent' | 'system';

export interface LatestRun {
  status: RunStatus;
  started_at: string;
  finished_at: string | null;
  agent: string | null;
  channel: string | null;
}

export interface CollabTaskRow {
  id: string;
  title: string;
  task_type: string;
  status: TaskStatus;
  priority: number;
  progress_pct: number;
  is_test: boolean;
  requires_approval: boolean;
  assigned_agent: string | null;
  assigned_agent_name: string | null;
  requested_by_agent: string | null;
  created_by_actor: ActorType;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  completed_at: string | null;
  attempt_count: number;
  max_attempts: number;
  lock_expires_at: string | null;
  last_error: string | null;
  run_count: number;
  latest_run: LatestRun | null;
  message_count: number;
  open_questions: number;
  cost_krw: number;
}

export interface CollabAgentSummary {
  code: string;
  name: string;
  platform: string | null;
  is_enabled: boolean;
  status: string;
  last_heartbeat_at: string | null;
  assigned_open: number;
  running: number;
  done: number;
  failed: number;
  runs_total: number;
}

export interface CollabRecentRun {
  id: string;
  task_id: string;
  task_title: string;
  is_test: boolean;
  status: RunStatus;
  attempt_no: number;
  agent: string | null;
  agent_name: string | null;
  channel: string | null;
  started_at: string;
  finished_at: string | null;
  duration_ms: number | null;
  error_code: string | null;
  error_message: string | null;
}

export interface CollabSummary {
  by_status: Record<TaskStatus, number>;
  agents: CollabAgentSummary[];
  pending_approvals: number;
  open_questions: number;
  cost_krw: number;
  runs_7d: { total: number; succeeded: number; failed: number; timeout: number; cancelled: number; running: number };
  recent_runs: CollabRecentRun[];
}

export interface CollabTaskInfo {
  id: string;
  title: string;
  task_type: string;
  status: TaskStatus;
  priority: number;
  progress_pct: number;
  is_test: boolean;
  requires_approval: boolean;
  assigned_agent: string | null;
  assigned_agent_name: string | null;
  requested_by_agent: string | null;
  created_by_actor: ActorType;
  created_by_user: string | null;
  locked_by_agent: string | null;
  locked_at: string | null;
  lock_expires_at: string | null;
  attempt_count: number;
  max_attempts: number;
  input: Json;
  output: Json;
  result_summary: string | null;
  last_error: string | null;
  hold_reason: string | null;
  parent_task_id: string | null;
  content_id: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  completed_at: string | null;
  due_at: string | null;
}

export interface CollabMessage {
  id: string;
  message_type: MessageType;
  from_actor: ActorType;
  from_agent: string | null;
  from_agent_name: string | null;
  from_user_id: string | null;
  to_agent: string | null;
  body: string;
  reply_to_id: string | null;
  run_id: string | null;
  channel: string | null;
  created_at: string;
  answered: boolean | null;
}

export interface CollabRun {
  id: string;
  attempt_no: number;
  status: RunStatus;
  agent: string | null;
  agent_name: string | null;
  channel: string | null;
  executor_ref: string | null;
  started_at: string;
  finished_at: string | null;
  duration_ms: number | null;
  error_code: string | null;
  error_message: string | null;
  output_summary: string | null;
  cost_krw: number;
  cost_usd: number;
}

export interface CollabReview {
  id: string;
  reviewer_type: string;
  reviewer_agent: string | null;
  reviewer_user_id: string | null;
  total_score: number | null;
  passed: boolean | null;
  criteria_scores: Json;
  comment: string | null;
  reviewed_at: string;
}

export interface CollabApproval {
  id: string;
  status: 'pending' | 'approved' | 'rejected' | 'changes_requested';
  requested_by_actor: ActorType | null;
  requested_at: string;
  decided_by: string | null;
  decided_at: string | null;
  rating: number | null;
  comment: string | null;
}

export interface CollabTaskDetail {
  task: CollabTaskInfo;
  messages: CollabMessage[];
  runs: CollabRun[];
  reviews: CollabReview[];
  approvals: CollabApproval[];
  cost: { cost_krw: number; cost_usd: number; records: number; estimated: boolean };
}

export interface NewTaskInput {
  title: string;
  taskType: string;
  instruction: string;
  assignTo: string | null;
  priority: number;
  isTest: boolean;
  requiresApproval: boolean;
  maxAttempts: number | null;
}
