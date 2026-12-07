/** Phase 2-B 자동 협업 엔진 (auto_get_status 응답) */
export type WorkerMode = 'mock' | 'live';

export interface WorkerConfig {
  enabled: boolean;
  mode: WorkerMode;
  emergency_stop: boolean;
  max_tasks_per_tick: number;
  max_reviews_per_tick: number;
  auto_review: boolean;
  tick_interval_minutes: number;
  call_timeout_seconds: number;
  max_output_tokens: number;
}

export interface WorkerTick {
  id: string;
  trigger: 'manual' | 'scheduled' | 'test';
  mode: WorkerMode;
  status: 'running' | 'completed' | 'failed' | 'aborted' | 'expired';
  started_at: string;
  finished_at: string | null;
  lease_expires_at: string;
  summary: { executed?: number; reviewed?: number; failed?: number; skipped?: number; errors?: number; events?: TickEvent[] };
  error: string | null;
}

export interface TickEvent {
  kind: 'executed' | 'reviewed' | 'skipped' | 'failed' | 'error';
  agent?: string;
  task_id?: string;
  detail: string;
  cost_krw?: number | null;
}

export interface ReservationRow {
  id: string;
  status: 'reserved' | 'committed' | 'released' | 'uncertain';
  purpose: 'execute' | 'review';
  task_id: string | null;
  agent: string | null;
  model: string | null;
  estimated_krw: number;
  actual_krw: number | null;
  error_code: string | null;
  reserved_at: string;
  reconciled_at: string | null;
}

export interface AutomationAgent {
  code: string;
  name: string;
  is_enabled: boolean;
  status: string;
  last_heartbeat_at: string | null;
  platform: string | null;
  credential_env_var: string | null;
  model: string | null;
  model_enabled: boolean | null;
  model_pricing: { input_usd?: number; output_usd?: number } | null;
  active_tokens: number;
  requests_24h: number;
  failed_24h: number;
}

export interface AgentTokenRow {
  id: string;
  agent: string;
  label: string;
  token_prefix: string;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
  revoke_reason: string | null;
  last_used_at: string | null;
  use_count: number;
}

export interface AutomationStatus {
  worker: WorkerConfig;
  agent_api: { require_verified_identity: boolean; rate_limit_per_minute: number; max_token_days: number };
  budget_limits: { daily_krw: number; per_task_krw: number; per_call_max_krw: number; usd_krw_rate: number };
  budget_monthly: { total?: number; by_platform?: Record<string, number> };
  scheduled_deployed: boolean;
  last_tick: WorkerTick | null;
  next_tick_at: string | null;
  recent_ticks: WorkerTick[];
  spend: { month_krw: number; day_krw: number; by_platform: Record<string, number>; estimated_month_krw: number };
  reservations: { reserved: number; committed: number; released: number; uncertain: number; recent: ReservationRow[] };
  agents: AutomationAgent[];
  tokens: AgentTokenRow[] | null;
  recent_failures: Array<{ created_at: string; agent: string | null; action: string; via: string | null; error_code: string | null; error_message: string | null }>;
  generated_at: string;
  viewer_is_admin: boolean;
}

export interface WorkerRunResponse {
  ok: boolean;
  error?: string;
  message?: string;
  report?: { started: boolean; reason?: string; message?: string; tick_id?: string; mode?: WorkerMode; status?: string; events: TickEvent[] };
}
