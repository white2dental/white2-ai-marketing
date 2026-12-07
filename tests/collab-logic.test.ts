import { describe, expect, it } from 'vitest';
import {
  allowedActions,
  buildThread,
  heartbeatAge,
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
