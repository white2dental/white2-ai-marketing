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
  max_review_calls: number;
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
  status: 'reserved' | 'dispatched' | 'committed' | 'released' | 'uncertain';
  purpose: 'execute' | 'review';
  task_id: string | null;
  agent: string | null;
  model: string | null;
  estimated_krw: number;
  actual_krw: number | null;
  error_code: string | null;
  reserved_at: string;
  reconciled_at: string | null;
  result_ref?: string;
  call_seq?: number;
  acked_at?: string | null;
  /** 관리자 대사 전까지 같은 작업의 자동 호출을 막고 있는 건 */
  needs_reconcile?: boolean;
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

/** Phase 2-C 정기 실행 기록 (schedule_runs, nonce 해시는 서버가 제외) */
export interface ScheduleRun {
  id: string;
  slot_at: string;
  interval_minutes: number;
  mode: WorkerMode;
  status: 'dispatched' | 'running' | 'completed' | 'failed' | 'skipped' | 'lost';
  deploy_id: string | null;
  dispatched_at: string;
  started_at: string | null;
  finished_at: string | null;
  start_attempts: number;
  tick_id: string | null;
  reason: string | null;
  summary: Record<string, unknown>;
}

/** Phase 2-C 정기 실행 현황 — 모두 서버 기록(예약 함수 신호·실행 기록)에서 계산된 값 */
export interface ScheduleStatus {
  enabled: boolean;
  interval_minutes: number | null;
  check_every_minutes: number;
  /** 운영(published) 배포의 예약 함수 신호가 최근 12분 안에 있음 */
  deployed: boolean;
  /** 운영(production·published) 배포의 예약 함수 신호만 */
  heartbeat: {
    last_seen_at: string;
    deploy_id: string | null;
    trigger_ready: boolean | null;
    last_decision: 'dispatched' | 'skipped' | null;
    last_reason: string | null;
    beats_total: number;
  } | null;
  /** 비운영(미리보기·브랜치·미게시) 배포 신호 — 참고용, 배포 확인 근거 아님 */
  other_signal?: { last_seen_at: string; deploy_id: string | null; deploy_context: string | null; deploy_published: boolean | null; beats_total: number } | null;
  blocked_reason: string | null;
  /** 진행 중(트리거 전송·실행 중)인 정기 실행이 있음 */
  running_now?: boolean;
  next_run_at: string | null;
  /** 실제 처리(실행·검수)했고 실패·불확실 없는 최근 실행 */
  last_success: ScheduleRun | null;
  /** 완료(할 일 없음·건너뜀만 포함) 최근 실행 */
  last_completed?: ScheduleRun | null;
  last_failure: ScheduleRun | null;
  active: ScheduleRun | null;
  recent_runs: ScheduleRun[];
}

export interface AutomationStatus {
  worker: WorkerConfig;
  agent_api: { require_verified_identity: boolean; rate_limit_per_minute: number; max_token_days: number };
  budget_limits: { daily_krw: number; per_task_krw: number; per_call_max_krw: number; usd_krw_rate: number };
  budget_monthly: { total?: number; by_platform?: Record<string, number> };
  scheduled_deployed: boolean;
  /** Phase 2-C 마이그레이션 적용 전(구버전 서버)에는 없음 */
  schedule?: ScheduleStatus;
  last_tick: WorkerTick | null;
  next_tick_at: string | null;
  recent_ticks: WorkerTick[];
  spend: { month_krw: number; day_krw: number; by_platform: Record<string, number>; estimated_month_krw: number };
  reservations: {
    reserved: number;
    dispatched?: number;
    committed: number;
    released: number;
    uncertain: number;
    unresolved?: number;
    recent: ReservationRow[];
  };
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
