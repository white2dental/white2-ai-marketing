import { describe, expect, it } from 'vitest';
import {
  allowedActions,
  buildThread,
  heartbeatAge,
  isInternalDevApproval,
  leaseState,
  taskStatusTone,
  validateNewTask,
} from '../src/modules/collaboration/collabLogic';
import { toDataError } from '../src/services/errors';
import { TASK_STATUSES, type CollabMessage } from '../src/types/collab';

const msg = (id: string, type: CollabMessage['message_type'], reply_to_id: string | null = null): CollabMessage => ({
  id,
  message_type: type,
  from_actor: 'agent',
  from_agent: 'claude-main',
  from_agent_name: 'Claude',
  from_user_id: null,
  to_agent: null,
  body: id,
  reply_to_id,
  run_id: null,
  channel: 'supabase_mcp',
  created_at: '2026-12-08T00:00:00Z',
  answered: null,
});

describe('allowedActions', () => {
  it('viewer 는 아무 조치도 할 수 없다', () => {
    for (const s of TASK_STATUSES) expect(allowedActions(s, 'viewer').size).toBe(0);
  });
  it('editor 는 메시지·우선순위·담당 변경만, 승인/보류/취소 불가', () => {
    const a = allowedActions('awaiting_approval', 'editor');
    expect(a.has('message')).toBe(true);
    expect(a.has('approve')).toBe(false);
    expect(a.has('hold')).toBe(false);
    expect(a.has('cancel')).toBe(false);
  });
  it('실행 중에는 담당 변경 불가', () => {
    expect(allowedActions('in_progress', 'owner').has('reassign')).toBe(false);
    expect(allowedActions('assigned', 'owner').has('reassign')).toBe(true);
  });
  it('승인 버튼은 승인 대기 상태에서만', () => {
    expect(allowedActions('awaiting_approval', 'admin').has('approve')).toBe(true);
    expect(allowedActions('review', 'admin').has('approve')).toBe(false);
  });
  it('보류/재개/재시도 상태 규칙', () => {
    expect(allowedActions('on_hold', 'admin').has('resume')).toBe(true);
    expect(allowedActions('on_hold', 'admin').has('hold')).toBe(false);
    expect(allowedActions('failed', 'admin').has('retry')).toBe(true);
    expect(allowedActions('done', 'admin').has('cancel')).toBe(false);
    expect(allowedActions('done', 'admin').has('retry')).toBe(false);
  });
  it('역할 정보가 없으면 조치 없음', () => {
    expect(allowedActions('awaiting_approval', null).size).toBe(0);
  });
});

describe('buildThread', () => {
  it('답변을 질문 아래로 묶고 순서를 유지한다', () => {
    const t = buildThread([msg('a', 'instruction'), msg('q', 'question'), msg('b', 'note'), msg('ans', 'answer', 'q')]);
    expect(t.map((x) => x.message.id)).toEqual(['a', 'q', 'b']);
    expect(t[1].replies.map((r) => r.id)).toEqual(['ans']);
  });
  it('원본 질문이 없는 답변은 최상위에 표시', () => {
    const t = buildThread([msg('ans', 'answer', 'missing')]);
    expect(t).toHaveLength(1);
  });
});

describe('leaseState / heartbeatAge', () => {
  const now = new Date('2026-12-08T10:00:00Z');
  it('실행 중이 아니면 잠금 없음', () => {
    expect(leaseState({ status: 'assigned', lock_expires_at: '2026-12-08T11:00:00Z' }, now)).toEqual({ kind: 'none' });
  });
  it('남은 시간 계산과 만료 판정', () => {
    expect(leaseState({ status: 'in_progress', lock_expires_at: '2026-12-08T10:30:00Z' }, now)).toEqual({ kind: 'active', minutesLeft: 30 });
    expect(leaseState({ status: 'in_progress', lock_expires_at: '2026-12-08T09:59:00Z' }, now)).toEqual({ kind: 'expired' });
  });
  it('heartbeat 기록이 없으면 null', () => {
    expect(heartbeatAge(null, now)).toBeNull();
    expect(heartbeatAge('2026-12-08T09:45:00Z', now)).toBe(15);
  });
});

describe('validateNewTask', () => {
  const base = { title: '제목', taskType: 'draft_review', instruction: '지시', priority: 3, maxAttempts: 3 };
  it('정상 입력', () => expect(validateNewTask(base)).toBeNull());
  it('task_type 은 snake_case', () => expect(validateNewTask({ ...base, taskType: 'Draft Review' })).toMatch(/작업 유형/));
  it('우선순위 범위', () => expect(validateNewTask({ ...base, priority: 7 })).toMatch(/우선순위/));
  it('시도 횟수 범위', () => expect(validateNewTask({ ...base, maxAttempts: 0 })).toMatch(/시도/));
  it('빈 지시 거부', () => expect(validateNewTask({ ...base, instruction: '  ' })).toMatch(/지시/));
});

describe('상태 표시와 오류 변환', () => {
  it('모든 상태에 색 톤이 있다', () => {
    for (const s of TASK_STATUSES) expect(taskStatusTone(s)).toBeTruthy();
  });
  it('중복 실행(55P03)은 충돌로 안내', () => {
    const e = toDataError({ code: '55P03', message: 'task is already running' });
    expect(e.kind).toBe('conflict');
    expect(e.message).toMatch(/중복 실행/);
  });
  it('상태 전이 오류(55000)는 입력 오류로 안내', () => {
    expect(toDataError({ code: '55000', message: 'x' }).kind).toBe('invalid');
  });
});

// ---- Phase 2-B 자동화 화면 로직 ----
import { liveBlockers, nextCheckLabel, scheduleBlockLabel, scheduleState, usagePct, validateIssueToken, validateModelForm } from '../src/modules/collaboration/automationLogic';
import type { AutomationStatus, ScheduleStatus } from '../src/types/automation';

const baseSchedule = (): ScheduleStatus => ({
  enabled: false, interval_minutes: 15, check_every_minutes: 5, deployed: false, heartbeat: null,
  blocked_reason: 'NOT_DEPLOYED', next_run_at: null, last_success: null, last_failure: null, active: null, recent_runs: [],
});

const baseStatus = (): AutomationStatus => ({
  worker: { enabled: false, mode: 'mock', emergency_stop: false, max_tasks_per_tick: 1, max_reviews_per_tick: 1, auto_review: true, tick_interval_minutes: 15, call_timeout_seconds: 25, max_output_tokens: 2000, max_review_calls: 2 },
  agent_api: { require_verified_identity: false, rate_limit_per_minute: 60, max_token_days: 90 },
  budget_limits: { daily_krw: 0, per_task_krw: 0, per_call_max_krw: 0, usd_krw_rate: 0 },
  budget_monthly: { total: 0, by_platform: { openai: 0, anthropic: 0 } },
  scheduled_deployed: false,
  last_tick: null,
  next_tick_at: null,
  recent_ticks: [],
  spend: { month_krw: 0, day_krw: 0, by_platform: {}, estimated_month_krw: 0 },
  reservations: { reserved: 0, committed: 0, released: 0, uncertain: 0, recent: [] },
  agents: [{ code: 'claude-main', name: 'Claude 에이전트', is_enabled: true, status: 'idle', last_heartbeat_at: null, platform: 'anthropic', credential_env_var: 'ANTHROPIC_API_KEY', model: null, model_enabled: null, model_pricing: null, active_tokens: 0, requests_24h: 0, failed_24h: 0 }],
  tokens: [],
  recent_failures: [],
  generated_at: '2026-12-07T00:00:00Z',
  viewer_is_admin: true,
});

describe('자동화 화면 로직', () => {
  it('기본값(미설정)은 실제 호출 차단 사유를 모두 표시 (fail closed)', () => {
    const b = liveBlockers(baseStatus(), { providers: { anthropic: false }, worker_tokens: { 'claude-main': false }, service_role: true });
    expect(b).toContain('실행 모드가 모의입니다');
    expect(b).toContain('자동 실행 스위치 꺼짐');
    expect(b.some((x) => x.startsWith('예산 미설정'))).toBe(true);
    expect(b).toContain('Claude 에이전트: 모델 미설정');
    expect(b.some((x) => x.includes('API 키 연결 미설정'))).toBe(true);
    expect(b.some((x) => x.includes('워커 토큰 연결 미설정'))).toBe(true);
  });
  it('모두 설정되면 차단 사유 없음', () => {
    const s = baseStatus();
    s.worker = { ...s.worker, mode: 'live', enabled: true };
    s.budget_limits = { daily_krw: 1000, per_task_krw: 500, per_call_max_krw: 200, usd_krw_rate: 1400 };
    s.budget_monthly = { total: 30000, by_platform: { anthropic: 30000 } };
    s.agents[0] = { ...s.agents[0], model: 'model-x', model_enabled: true };
    expect(liveBlockers(s, { providers: { anthropic: true }, worker_tokens: { 'claude-main': true }, service_role: true })).toEqual([]);
    expect(liveBlockers(s, null)).toEqual(['Claude 에이전트: API 키 설정 여부 확인 불가']);
  });
  it('다음 점검: 서버 값만 사용 — 미연동·미배포·차단 사유·비상 정지 우선, 정상일 때만 시각', () => {
    const s = baseStatus();
    expect(nextCheckLabel(s, (x) => x)).toContain('미연동');           // Phase 2-C 마이그레이션 전(구버전 서버)
    s.schedule = baseSchedule();
    expect(nextCheckLabel(s, (x) => x)).toContain('미배포');
    s.scheduled_deployed = true;
    s.schedule = { ...baseSchedule(), deployed: true, blocked_reason: 'SCHEDULE_DISABLED' };
    expect(nextCheckLabel(s, (x) => x)).toContain('정기 실행 스위치 꺼짐');
    s.schedule = { ...baseSchedule(), deployed: true, enabled: true, blocked_reason: null, next_run_at: '2027-01-01T00:15:00Z' };
    s.next_tick_at = '2027-01-01T00:15:00Z';
    expect(nextCheckLabel(s, (x) => `T(${x})`)).toBe('T(2027-01-01T00:15:00Z) 이후 첫 5분 점검');
    s.worker.emergency_stop = true;
    expect(nextCheckLabel(s, (x) => x)).toContain('비상 정지');
  });
  it('정기 실행 상태 배지: 고정값 없이 신호·차단 사유로만 판단', () => {
    expect(scheduleState(undefined).label).toContain('미연동');
    expect(scheduleState(baseSchedule()).label).toContain('미배포');
    expect(scheduleState({ ...baseSchedule(), deployed: true, blocked_reason: 'WORKER_DISABLED' })).toEqual({ tone: 'serious', label: '배포됨 · 실행 차단' });
    expect(scheduleState({ ...baseSchedule(), deployed: true, enabled: true, blocked_reason: null })).toEqual({ tone: 'good', label: '동작' });
    expect(scheduleState({ ...baseSchedule(), deployed: true, enabled: true, blocked_reason: null, running_now: true }).label).toContain('실행 중');
    expect(scheduleBlockLabel('TRIGGER_NOT_CONFIGURED')).toContain('서명 비밀');
    expect(scheduleBlockLabel('TICK_NOT_CLOSED')).toContain('실패로 처리');
    expect(scheduleBlockLabel('STOPPED_SCHEDULE_DISABLED')).toContain('중지');
    expect(scheduleBlockLabel('TICK_RUNNING')).toContain('다음 점검');
    expect(scheduleBlockLabel('SOMETHING_NEW')).toBe('SOMETHING_NEW');   // 모르는 코드는 그대로 표시(숨기지 않음)
    expect(scheduleBlockLabel(null)).toBeNull();
    expect(scheduleBlockLabel('TRIGGER_HTTP_404')).toContain('HTTP 404');
    expect(scheduleBlockLabel('NOT_FINISHED')).toContain('회수');
  });
  it('사용률: 한도 미설정이면 null', () => {
    expect(usagePct(50, 0)).toBeNull();
    expect(usagePct(50, 200)).toBe(25);
  });
  it('토큰·모델 입력 검증', () => {
    expect(validateIssueToken('', 30, 90)).toBeTruthy();
    expect(validateIssueToken('워커용', 91, 90)).toBeTruthy();
    expect(validateIssueToken('워커용', 30, 90)).toBeNull();
    expect(validateModelForm({ modelCode: 'a b', inputUsd: 1, outputUsd: 1 })).toBeTruthy();
    expect(validateModelForm({ modelCode: 'model-x', inputUsd: -1, outputUsd: 1 })).toBeTruthy();
    expect(validateModelForm({ modelCode: 'model-x', inputUsd: 1, outputUsd: 5 })).toBeNull();
  });
});

describe('isInternalDevApproval', () => {
  const comment = '[GPT 내부 개발 승인 · 운영 승인 아님] 확인';
  it('GPT 내부 승인과 사람 승인을 구분한다', () => {
    expect(isInternalDevApproval({ status: 'approved', decided_by: null, comment })).toBe(true);
    expect(isInternalDevApproval({ status: 'approved', decided_by: 'user-1', comment })).toBe(false);
    expect(isInternalDevApproval({ status: 'approved', decided_by: null, comment: '확인' })).toBe(false);
    expect(isInternalDevApproval({ status: 'pending', decided_by: null, comment: null })).toBe(false);
  });
});
