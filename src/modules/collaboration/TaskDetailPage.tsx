import { useCallback, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useAuth } from '../../auth/AuthContext';
import { Badge } from '../../components/ui/Badge';
import { runStatusTone } from '../../components/ui/badgeTone';
import { EmptyState } from '../../components/ui/EmptyState';
import { Panel } from '../../components/ui/Panel';
import { StatTile } from '../../components/ui/StatTile';
import { fmtDateTime, fmtDuration, fmtKrw, fmtNumber, fmtUsd } from '../../lib/format';
import { RUN_STATUS_LABELS, label } from '../../lib/labels';
import { DataError, toDataError } from '../../services/errors';
import {
  cancelTask,
  decideApproval,
  getCollabTask,
  postCollabMessage,
  retryTask,
  setTaskHold,
  updateCollabTask,
  type AdminMessageType,
  type ApprovalDecision,
} from '../../services/collabService';
import type { CollabMessage, CollabTaskDetail } from '../../types/collab';
import { Progress } from './Progress';
import {
  CHANNEL_LABELS,
  MESSAGE_TYPE_LABELS,
  PRIORITY_LABELS,
  TASK_STATUS_LABELS,
  actorLabel,
  agentKind,
  allowedActions,
  buildThread,
  leaseState,
  taskStatusTone,
  type Role,
} from './collabLogic';
import { ExecutionModeNotice } from './ExecutionModeNotice';
import { useAsyncData } from './useAsyncData';

export function TaskDetailPage() {
  const { taskId = '' } = useParams();
  const loadTask = useCallback(() => getCollabTask(taskId), [taskId]);
  const { data, error, loading, reload } = useAsyncData(loadTask);

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <Link to="/collaboration" className="small">
            ← 공동 작업실
          </Link>
          <h1>{data?.task.title ?? '작업 상세'}</h1>
        </div>
        <button className="btn" onClick={reload} disabled={loading}>
          새로고침
        </button>
      </div>
      {error && (
        <div className="alert alert-error" role="alert">
          {error.kind === 'unknown' && /not found/.test(error.message) ? '작업을 찾을 수 없습니다.' : error.message}
        </div>
      )}
      {loading && !data && <div className="loading">불러오는 중…</div>}
      {data && <Detail d={data} onChanged={reload} stale={loading} />}
    </div>
  );
}

function Detail({ d, onChanged, stale }: { d: CollabTaskDetail; onChanged: () => void; stale: boolean }) {
  const t = d.task;
  const lease = leaseState(t);
  const input = typeof t.input === 'object' && t.input && !Array.isArray(t.input) ? (t.input as Record<string, unknown>) : {};
  const instruction = input.instruction;
  const outputText = typeof t.output === 'object' && t.output && !Array.isArray(t.output) ? (t.output as Record<string, unknown>).text : null;

  return (
    <div className={stale ? 'is-stale' : ''}>
      <div className="row-gap wrap">
        <Badge tone={taskStatusTone(t.status)}>{TASK_STATUS_LABELS[t.status]}</Badge>
        {t.is_test && <Badge tone="warning">TEST 작업</Badge>}
        <span className="muted small">
          <code>{t.task_type}</code> · 우선순위 {PRIORITY_LABELS[t.priority] ?? t.priority} · 요청 {t.requested_by_agent ?? '관리자'} · 등록{' '}
          {fmtDateTime(t.created_at)}
        </span>
        {typeof input.room_id === 'string' && <Link className="small" to={`/collaboration/room?id=${input.room_id}`}>이 작업을 만든 회의 보기</Link>}
      </div>

      <div className="stat-grid">
        <StatTile label="진행률" value={<Progress pct={t.progress_pct} />} hint={t.result_summary ?? undefined} />
        <StatTile label="담당 AI" value={t.assigned_agent_name ?? '미배정'} />
        <StatTile
          label="실행"
          value={d.runs.length ? `${fmtNumber(d.runs.length)}회` : '실행 기록 없음'}
          hint={`시도 ${t.attempt_count}/${t.max_attempts}`}
          tone={d.runs.length ? 'default' : 'muted'}
        />
        <StatTile
          label="잠금"
          value={lease.kind === 'active' ? `${t.locked_by_agent} 실행 중` : lease.kind === 'expired' ? '잠금 만료' : '없음'}
          hint={lease.kind === 'active' ? `${lease.minutesLeft}분 후 만료 (${fmtDateTime(t.lock_expires_at)})` : lease.kind === 'expired' ? '다음 실행 시작 시 시간초과로 정리됨' : undefined}
          tone={lease.kind === 'expired' ? 'warning' : 'default'}
        />
        <StatTile
          label="비용"
          value={fmtKrw(d.cost.cost_krw)}
          hint={d.cost.records ? `${d.cost.records}건 기록${d.cost.estimated ? ' (추정 포함)' : ''} · ${fmtUsd(d.cost.cost_usd)}` : '기록 없음'}
          tone={d.cost.records ? 'default' : 'muted'}
        />
      </div>

      {t.status === 'on_hold' && t.hold_reason && <div className="alert alert-warning">보류 사유: {t.hold_reason}</div>}
      {t.last_error && t.status !== 'done' && <div className="alert alert-error">최근 오류: {t.last_error}</div>}
      {d.runs.length === 0 && <ExecutionModeNotice />}

      <AdminActions d={d} onChanged={onChanged} />

      <div className="grid-2">
        <Panel title="지시 내용">
          {typeof instruction === 'string' ? <div className="pre-wrap">{instruction}</div> : <p className="muted">지시 내용 없음</p>}
        </Panel>
        <Panel title="결과물" subtitle={t.completed_at ? `완료 ${fmtDateTime(t.completed_at)}` : undefined}>
          {t.result_summary && <p>{t.result_summary}</p>}
          {typeof outputText === 'string' && <div className="pre-wrap">{outputText}</div>}
          {t.output && typeof t.output === 'object' && Object.keys(t.output).length > 0 ? (
            <details open={typeof outputText !== 'string'}>
              <summary>원본 데이터</summary>
              <pre className="json-view">{JSON.stringify(t.output, null, 2)}</pre>
            </details>
          ) : (
            <p className="muted">아직 등록된 결과가 없습니다.</p>
          )}
        </Panel>
      </div>

      <Panel title="AI 메시지 타임라인" subtitle="지시·질문·답변·결과·검수 의견·시스템 기록 (질문에 대한 답변은 들여쓰기로 표시)">
        {d.messages.length === 0 ? <EmptyState title="메시지 없음">아직 주고받은 메시지가 없습니다.</EmptyState> : <Timeline messages={d.messages} />}
        <MessageForm d={d} onChanged={onChanged} />
      </Panel>

      <div className="grid-2">
        <Panel title="검수 의견" subtitle="다른 AI 의 검수 결과 (자기 검수는 DB 에서 차단)">
          {d.reviews.length === 0 ? (
            <p className="muted">검수 기록 없음</p>
          ) : (
            <table className="data-table compact">
              <thead>
                <tr>
                  <th>시각</th>
                  <th>검수자</th>
                  <th className="num">점수</th>
                  <th>판정</th>
                  <th>의견</th>
                </tr>
              </thead>
              <tbody>
                {d.reviews.map((r) => (
                  <tr key={r.id}>
                    <td className="nowrap">{fmtDateTime(r.reviewed_at)}</td>
                    <td>{r.reviewer_agent ?? r.reviewer_type}</td>
                    <td className="num">{r.total_score ?? '—'}</td>
                    <td>{r.passed == null ? '—' : r.passed ? <Badge tone="good">통과</Badge> : <Badge tone="critical">반려</Badge>}</td>
                    <td className="small">{r.comment ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>
        <Panel title="관리자 승인 이력">
          {d.approvals.length === 0 ? (
            <p className="muted">승인 요청 없음</p>
          ) : (
            <table className="data-table compact">
              <thead>
                <tr>
                  <th>요청</th>
                  <th>상태</th>
                  <th>결정</th>
                  <th>평가</th>
                  <th>의견</th>
                </tr>
              </thead>
              <tbody>
                {d.approvals.map((a) => (
                  <tr key={a.id}>
                    <td className="nowrap">{fmtDateTime(a.requested_at)}</td>
                    <td>
                      <Badge tone={a.status === 'approved' ? 'good' : a.status === 'pending' ? 'warning' : a.status === 'rejected' ? 'critical' : 'serious'}>
                        {APPROVAL_LABELS[a.status]}
                      </Badge>
                    </td>
                    <td className="nowrap">{fmtDateTime(a.decided_at)}</td>
                    <td>{a.rating ? `${a.rating}/5` : '—'}</td>
                    <td className="small">{a.comment ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>
      </div>

      <Panel title="실행 기록" subtitle="agent_claim_task 로 실행을 시작한 기록만 표시됩니다.">
        {d.runs.length === 0 ? (
          <EmptyState title="실행 기록 없음">이 작업은 아직 어떤 AI 도 실행을 시작하지 않았습니다.</EmptyState>
        ) : (
          <div className="table-scroll">
            <table className="data-table compact">
              <thead>
                <tr>
                  <th>시도</th>
                  <th>에이전트</th>
                  <th>상태</th>
                  <th>시작</th>
                  <th>종료</th>
                  <th className="num">소요</th>
                  <th>경로</th>
                  <th className="num">비용</th>
                  <th>요약/오류</th>
                </tr>
              </thead>
              <tbody>
                {d.runs.map((r) => (
                  <tr key={r.id}>
                    <td>#{r.attempt_no}</td>
                    <td>{r.agent_name ?? '—'}</td>
                    <td>
                      <Badge tone={runStatusTone(r.status)}>{label(RUN_STATUS_LABELS, r.status)}</Badge>
                    </td>
                    <td className="nowrap">{fmtDateTime(r.started_at)}</td>
                    <td className="nowrap">{fmtDateTime(r.finished_at)}</td>
                    <td className="num">{fmtDuration(r.duration_ms)}</td>
                    <td className="small">
                      {label(CHANNEL_LABELS, r.channel)}
                      {r.executor_ref && <div className="muted">{r.executor_ref}</div>}
                    </td>
                    <td className="num">{r.cost_krw > 0 ? fmtKrw(r.cost_krw) : '—'}</td>
                    <td className="small">{r.error_code ? <span className="error-cell">{`${r.error_code}: ${r.error_message ?? ''}`}</span> : (r.output_summary ?? '—')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}

const APPROVAL_LABELS: Record<string, string> = { pending: '대기', approved: '승인', rejected: '반려', changes_requested: '수정 요청' };

function Timeline({ messages }: { messages: CollabMessage[] }) {
  const thread = buildThread(messages);
  return (
    <ol className="timeline">
      {thread.map(({ message, replies }) => (
        <li key={message.id}>
          <MessageItem m={message} />
          {replies.length > 0 && (
            <ol className="timeline replies">
              {replies.map((r) => (
                <li key={r.id}>
                  <MessageItem m={r} />
                </li>
              ))}
            </ol>
          )}
        </li>
      ))}
    </ol>
  );
}

function MessageItem({ m }: { m: CollabMessage }) {
  const kind = m.from_actor === 'agent' ? agentKind(m.from_agent) : m.from_actor;
  return (
    <div className={`msg msg-${kind} msg-type-${m.message_type}`}>
      <div className="msg-head">
        <b>{actorLabel(m)}</b>
        <Badge tone={m.message_type === 'question' ? (m.answered ? 'good' : 'warning') : m.message_type === 'system' ? 'offline' : 'neutral'}>
          {MESSAGE_TYPE_LABELS[m.message_type]}
          {m.message_type === 'question' && (m.answered ? ' · 답변됨' : ' · 미답변')}
        </Badge>
        {m.to_agent && <span className="muted small">→ {m.to_agent}</span>}
        <span className="muted small">{fmtDateTime(m.created_at)}</span>
        {m.channel && <span className="muted small">{label(CHANNEL_LABELS, m.channel)}</span>}
      </div>
      <div className="msg-body pre-wrap">{m.body}</div>
    </div>
  );
}

function useAction(onChanged: () => void) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  async function run(fn: () => Promise<unknown>, okText: string) {
    setBusy(true);
    setMsg(null);
    try {
      await fn();
      setMsg({ kind: 'ok', text: okText });
      onChanged();
    } catch (e) {
      setMsg({ kind: 'error', text: (e instanceof DataError ? e : toDataError(e)).message });
    } finally {
      setBusy(false);
    }
  }
  return { busy, msg, run };
}

function AdminActions({ d, onChanged }: { d: CollabTaskDetail; onChanged: () => void }) {
  const { profile } = useAuth();
  const role = (profile?.is_active ? profile.role : null) as Role | null;
  const t = d.task;
  const actions = allowedActions(t.status, role);
  const { busy, msg, run } = useAction(onChanged);
  const [comment, setComment] = useState('');
  const [rating, setRating] = useState<number | ''>('');
  const agentCodes = ['gpt-main', 'claude-main', 'gemini-main'];

  const decide = (decision: ApprovalDecision) => {
    if (decision !== 'approved' && !comment.trim()) {
      window.alert('수정 요청·반려 시 의견을 입력하십시오.');
      return;
    }
    void run(() => decideApproval(t.id, decision, comment.trim(), rating === '' ? null : rating), '처리되었습니다.');
  };
  const askReason = (q: string) => {
    const r = window.prompt(q);
    return r && r.trim() ? r.trim() : null;
  };

  if (actions.size === 0) return null;

  return (
    <Panel title="관리자 조치" subtitle="모든 조치는 감사 로그와 타임라인에 기록됩니다.">
      {actions.has('approve') && (
        <div className="approval-box">
          <label>
            검수·승인 의견
            <textarea rows={2} value={comment} onChange={(e) => setComment(e.target.value)} placeholder="수정 요청·반려 시 필수" />
          </label>
          <label>
            평가
            <select value={rating} onChange={(e) => setRating(e.target.value === '' ? '' : Number(e.target.value))}>
              <option value="">선택 안 함</option>
              {[5, 4, 3, 2, 1].map((n) => (
                <option key={n} value={n}>
                  {n}점
                </option>
              ))}
            </select>
          </label>
          <div className="row-gap">
            <button className="btn btn-primary" disabled={busy} onClick={() => decide('approved')}>
              승인
            </button>
            <button className="btn" disabled={busy} onClick={() => decide('changes_requested')}>
              수정 요청
            </button>
            <button className="btn btn-danger" disabled={busy} onClick={() => decide('rejected')}>
              반려(취소)
            </button>
          </div>
        </div>
      )}
      <div className="row-gap wrap">
        {actions.has('hold') && (
          <button
            className="btn"
            disabled={busy}
            onClick={() => {
              const r = askReason('보류 사유를 입력하십시오. (실행 중이면 실행 기록이 취소로 종료됩니다)');
              if (r) void run(() => setTaskHold(t.id, true, r), '보류되었습니다.');
            }}
          >
            보류
          </button>
        )}
        {actions.has('resume') && (
          <button className="btn btn-primary" disabled={busy} onClick={() => void run(() => setTaskHold(t.id, false, ''), '보류가 해제되었습니다.')}>
            보류 해제
          </button>
        )}
        {actions.has('retry') && (
          <button
            className="btn"
            disabled={busy}
            onClick={() => {
              const r = askReason('재시도 사유를 입력하십시오.');
              if (r) void run(() => retryTask(t.id, r), '재시도 대기 상태로 변경되었습니다.');
            }}
          >
            재시도
          </button>
        )}
        {actions.has('cancel') && (
          <button
            className="btn btn-danger"
            disabled={busy}
            onClick={() => {
              const r = askReason('취소 사유를 입력하십시오.');
              if (r) void run(() => cancelTask(t.id, r), '취소되었습니다.');
            }}
          >
            작업 취소
          </button>
        )}
        {actions.has('reassign') && (
          <select
            aria-label="담당 AI 변경"
            disabled={busy}
            value=""
            onChange={(e) => {
              const v = e.target.value;
              if (!v) return;
              void run(
                () => updateCollabTask(t.id, v === '__none' ? { unassign: true } : { assignTo: v }, '관리자 화면에서 담당 변경'),
                '담당이 변경되었습니다.',
              );
            }}
          >
            <option value="">담당 AI 변경…</option>
            {agentCodes
              .filter((c) => c !== t.assigned_agent)
              .map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            {t.assigned_agent && <option value="__none">배정 해제</option>}
          </select>
        )}
        {actions.has('priority') && (
          <select
            aria-label="우선순위 변경"
            disabled={busy}
            value={t.priority}
            onChange={(e) => void run(() => updateCollabTask(t.id, { priority: Number(e.target.value) }, '관리자 화면에서 우선순위 변경'), '우선순위가 변경되었습니다.')}
          >
            {[1, 2, 3, 4, 5].map((p) => (
              <option key={p} value={p}>
                우선순위 {PRIORITY_LABELS[p]}
              </option>
            ))}
          </select>
        )}
      </div>
      {msg && <div className={`alert ${msg.kind === 'ok' ? 'alert-success' : 'alert-error'}`}>{msg.text}</div>}
    </Panel>
  );
}

function MessageForm({ d, onChanged }: { d: CollabTaskDetail; onChanged: () => void }) {
  const { profile } = useAuth();
  const role = (profile?.is_active ? profile.role : null) as Role | null;
  const { busy, msg, run } = useAction(onChanged);
  const [type, setType] = useState<AdminMessageType>('instruction');
  const [body, setBody] = useState('');
  const [to, setTo] = useState(d.task.assigned_agent ?? '');
  const [replyTo, setReplyTo] = useState('');
  if (!allowedActions(d.task.status, role).has('message')) return null;
  const openQuestions = d.messages.filter((m) => m.message_type === 'question' && !m.answered);

  return (
    <form
      className="message-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!body.trim()) return;
        if (type === 'answer' && !replyTo) {
          window.alert('답변할 질문을 선택하십시오.');
          return;
        }
        void run(async () => {
          await postCollabMessage(d.task.id, type, body.trim(), to || null, type === 'answer' ? replyTo : null);
          setBody('');
          setReplyTo('');
        }, '메시지가 등록되었습니다.');
      }}
    >
      <div className="row-gap wrap">
        <select aria-label="메시지 유형" value={type} onChange={(e) => setType(e.target.value as AdminMessageType)}>
          <option value="instruction">추가 지시</option>
          <option value="feedback">검수 의견</option>
          <option value="answer" disabled={openQuestions.length === 0}>
            질문에 답변
          </option>
          <option value="note">메모</option>
        </select>
        <select aria-label="받는 AI" value={to} onChange={(e) => setTo(e.target.value)}>
          <option value="">받는 AI 지정 안 함</option>
          <option value="gpt-main">gpt-main</option>
          <option value="claude-main">claude-main</option>
          <option value="gemini-main">gemini-main</option>
        </select>
        {type === 'answer' && (
          <select aria-label="답변할 질문" value={replyTo} onChange={(e) => setReplyTo(e.target.value)}>
            <option value="">질문 선택…</option>
            {openQuestions.map((q) => (
              <option key={q.id} value={q.id}>
                {actorLabel(q)}: {q.body.slice(0, 40)}
              </option>
            ))}
          </select>
        )}
      </div>
      <textarea rows={3} value={body} onChange={(e) => setBody(e.target.value)} maxLength={50000} placeholder="GPT·Claude 가 다음 확인 시 읽는 메시지입니다." />
      <div className="row-gap">
        <button className="btn btn-primary" type="submit" disabled={busy || !body.trim()}>
          {busy ? '등록 중…' : '메시지 등록'}
        </button>
      </div>
      {msg && <div className={`alert ${msg.kind === 'ok' ? 'alert-success' : 'alert-error'}`}>{msg.text}</div>}
    </form>
  );
}
