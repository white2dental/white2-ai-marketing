import { useCallback, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { hasMinRole, useAuth } from '../../auth/AuthContext';
import { BarChart } from '../../components/charts/Charts';
import { SERIES } from '../../components/charts/palette';
import { Badge } from '../../components/ui/Badge';
import { agentTone, runStatusTone } from '../../components/ui/badgeTone';
import { EmptyState } from '../../components/ui/EmptyState';
import { Panel } from '../../components/ui/Panel';
import { StatTile } from '../../components/ui/StatTile';
import { ViewToggle, type ViewMode } from '../../components/ui/ViewToggle';
import { fmtDateTime, fmtDuration, fmtKrw, fmtNumber } from '../../lib/format';
import { AGENT_STATUS_LABELS, RUN_STATUS_LABELS, ROLE_RANK, label } from '../../lib/labels';
import { DataError, toDataError } from '../../services/errors';
import { getCollabSummary, listCollabTasks, setAgentEnabled } from '../../services/collabService';
import { TASK_STATUSES, type CollabAgentSummary, type CollabSummary, type TaskStatus } from '../../types/collab';
import {
  CHANNEL_LABELS,
  PRIORITY_LABELS,
  TASK_STATUS_COLOR,
  TASK_STATUS_LABELS,
  fmtAgo,
  heartbeatAge,
  taskStatusTone,
} from './collabLogic';
import { ExecutionModeNotice } from './ExecutionModeNotice';
import { NewTaskForm } from './NewTaskForm';
import { Progress } from './Progress';
import { useAsyncData } from './useAsyncData';

const OPEN_STATUSES: TaskStatus[] = ['queued', 'assigned', 'in_progress', 'review', 'awaiting_approval', 'on_hold', 'failed'];

export function CollaborationPage() {
  const { profile } = useAuth();
  const canCreate = hasMinRole(profile, ROLE_RANK.editor);
  const [includeTest, setIncludeTest] = useState(true);
  const [statusFilter, setStatusFilter] = useState<'open' | 'all' | TaskStatus>('open');
  const [agentFilter, setAgentFilter] = useState('');
  const [search, setSearch] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [showForm, setShowForm] = useState(false);

  const loadSummary = useCallback(() => getCollabSummary(includeTest), [includeTest]);
  const loadTasks = useCallback(() => {
    const statuses = statusFilter === 'all' ? null : statusFilter === 'open' ? OPEN_STATUSES : [statusFilter];
    return listCollabTasks({ includeTest, statuses, agent: agentFilter || null, search: appliedSearch || null });
  }, [includeTest, statusFilter, agentFilter, appliedSearch]);
  const summary = useAsyncData(loadSummary);
  const tasks = useAsyncData(loadTasks);
  const reloadAll = () => {
    summary.reload();
    tasks.reload();
  };
  const error = summary.error ?? tasks.error;

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>GPT·Claude 공동 작업실</h1>
          <p className="muted">작업 등록 → 담당 AI 실행 → 상호 검수 → 관리자 승인까지의 전체 흐름과 이력을 확인합니다.</p>
        </div>
        <div className="row-gap">
          <label className="switch-label">
            <input type="checkbox" checked={includeTest} onChange={(e) => setIncludeTest(e.target.checked)} /> 테스트 작업 포함
          </label>
          <Link className="btn" to="/collaboration/room">
            AI 단톡방
          </Link>
          <Link className="btn" to="/collaboration/automation">
            자동 실행 관리
          </Link>
          <button className="btn" onClick={reloadAll} disabled={summary.loading || tasks.loading}>
            새로고침
          </button>
          {canCreate && (
            <button className="btn btn-primary" onClick={() => setShowForm((v) => !v)}>
              {showForm ? '등록 닫기' : '작업 등록'}
            </button>
          )}
        </div>
      </div>

      <ExecutionModeNotice />

      {error && (
        <div className={`alert ${error.kind === 'schema_missing' ? 'alert-warning' : 'alert-error'}`} role="alert">
          {error.kind === 'schema_missing'
            ? '공동 작업실 마이그레이션(20261208000100_collab_engine.sql)이 적용되지 않았습니다. docs/COLLABORATION.md 를 참고하십시오.'
            : error.message}
        </div>
      )}

      {showForm && canCreate && (
        <NewTaskForm
          agents={summary.data?.agents ?? []}
          onCreated={() => {
            setShowForm(false);
            reloadAll();
          }}
        />
      )}

      {summary.data && <SummarySection s={summary.data} includeTest={includeTest} onChanged={reloadAll} />}

      <Panel
        title="작업 목록"
        subtitle={includeTest ? '테스트 작업 포함 (TEST 배지로 구분)' : '운영 작업만 표시'}
        actions={
          <div className="filter-inline">
            <select aria-label="상태" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)}>
              <option value="open">진행 중·대기 전체</option>
              <option value="all">전체 상태</option>
              {TASK_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {TASK_STATUS_LABELS[s]}
                </option>
              ))}
            </select>
            <select aria-label="담당 AI" value={agentFilter} onChange={(e) => setAgentFilter(e.target.value)}>
              <option value="">담당 AI 전체</option>
              {(summary.data?.agents ?? []).map((a) => (
                <option key={a.code} value={a.code}>
                  {a.name}
                </option>
              ))}
            </select>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                setAppliedSearch(search);
              }}
            >
              <input aria-label="제목 검색" placeholder="제목 검색" value={search} onChange={(e) => setSearch(e.target.value)} />
            </form>
          </div>
        }
      >
        {tasks.loading && !tasks.data && <div className="loading">불러오는 중…</div>}
        {tasks.data && tasks.data.length === 0 && (
          <EmptyState title="표시할 작업이 없습니다">
            아직 등록된 작업이 없거나 필터 조건에 맞는 작업이 없습니다. GPT·Claude 는 Supabase 연동으로 작업을 등록하며, 관리자는 위의 <b>작업 등록</b>을
            사용할 수 있습니다.
          </EmptyState>
        )}
        {tasks.data && tasks.data.length > 0 && (
          <div className={`table-scroll ${tasks.loading ? 'is-stale' : ''}`}>
            <table className="data-table">
              <thead>
                <tr>
                  <th>작업</th>
                  <th>상태</th>
                  <th>우선순위</th>
                  <th>담당 AI</th>
                  <th>요청</th>
                  <th className="num">진행률</th>
                  <th>최근 실행</th>
                  <th className="num">메시지</th>
                  <th className="num">비용</th>
                  <th>요청 시각</th>
                </tr>
              </thead>
              <tbody>
                {tasks.data.map((t) => (
                  <tr key={t.id}>
                    <td>
                      <Link to={`/collaboration/${t.id}`} className="task-link">
                        {t.title}
                      </Link>
                      <div className="muted small">
                        <code>{t.task_type}</code> {t.is_test && <Badge tone="warning">TEST</Badge>}
                        {t.open_questions > 0 && <Badge tone="warning">미답변 질문 {t.open_questions}</Badge>}
                      </div>
                    </td>
                    <td>
                      <Badge tone={taskStatusTone(t.status)}>{TASK_STATUS_LABELS[t.status]}</Badge>
                      {t.attempt_count > 0 && (
                        <div className="muted small">
                          시도 {t.attempt_count}/{t.max_attempts}
                        </div>
                      )}
                    </td>
                    <td className="nowrap">{PRIORITY_LABELS[t.priority] ?? t.priority}</td>
                    <td>{t.assigned_agent_name ?? <span className="muted">미배정</span>}</td>
                    <td className="small">{t.requested_by_agent ?? (t.created_by_actor === 'user' ? '관리자' : t.created_by_actor)}</td>
                    <td className="num">
                      <Progress pct={t.progress_pct} />
                    </td>
                    <td className="small">
                      {t.latest_run ? (
                        <>
                          <Badge tone={runStatusTone(t.latest_run.status)}>{label(RUN_STATUS_LABELS, t.latest_run.status)}</Badge>
                          <div className="muted nowrap">{fmtDateTime(t.latest_run.started_at)}</div>
                        </>
                      ) : (
                        <span className="muted">실행 기록 없음</span>
                      )}
                    </td>
                    <td className="num">{fmtNumber(t.message_count)}</td>
                    <td className="num">{t.cost_krw > 0 ? fmtKrw(t.cost_krw) : '—'}</td>
                    <td className="nowrap small">{fmtDateTime(t.created_at)}</td>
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

function SummarySection({ s, includeTest, onChanged }: { s: CollabSummary; includeTest: boolean; onChanged: () => void }) {
  const [view, setView] = useState<ViewMode>('chart');
  const by = s.by_status;
  const open = by.queued + by.assigned + by.in_progress + by.review + by.awaiting_approval + by.on_hold;
  const chartStatuses = useMemo(() => TASK_STATUSES.filter((st) => st !== 'cancelled'), []);
  const total = TASK_STATUSES.reduce((n, st) => n + (by[st] ?? 0), 0);

  return (
    <>
      <div className="stat-grid">
        <StatTile label="진행 중·대기 작업" value={fmtNumber(open)} hint={`전체 ${fmtNumber(total)}건`} />
        <StatTile label="실행 중" value={fmtNumber(by.in_progress)} hint="에이전트가 실행을 시작(claim)한 작업" />
        <StatTile
          label="관리자 승인 대기"
          value={fmtNumber(s.pending_approvals)}
          tone={s.pending_approvals > 0 ? 'warning' : 'default'}
          hint="승인·수정 요청·반려 필요"
        />
        <StatTile label="미답변 질문" value={fmtNumber(s.open_questions)} tone={s.open_questions > 0 ? 'warning' : 'default'} />
        <StatTile label="실패·보류" value={fmtNumber(by.failed + by.on_hold)} tone={by.failed + by.on_hold > 0 ? 'critical' : 'default'} />
        <StatTile label="기록된 비용" value={fmtKrw(s.cost_krw)} hint="에이전트가 기록한 사용량 기준" tone={s.cost_krw > 0 ? 'default' : 'muted'} />
      </div>

      <div className="grid-2">
        <Panel
          title="상태별 작업 수"
          subtitle={`${includeTest ? '테스트 포함' : '운영 작업만'} · 취소 ${fmtNumber(by.cancelled)}건 제외`}
          actions={<ViewToggle value={view} onChange={setView} />}
        >
          {total === 0 ? (
            <EmptyState title="작업 없음">등록된 작업이 없습니다.</EmptyState>
          ) : view === 'chart' ? (
            <BarChart
              ariaLabel="상태별 작업 수"
              labels={chartStatuses.map((st) => TASK_STATUS_LABELS[st])}
              series={[{ label: '작업 수', color: SERIES.blue, data: chartStatuses.map((st) => by[st] ?? 0) }]}
              colorsPerBar={chartStatuses.map((st) => TASK_STATUS_COLOR[st])}
              horizontal
              height={260}
            />
          ) : (
            <table className="data-table compact">
              <tbody>
                {TASK_STATUSES.map((st) => (
                  <tr key={st}>
                    <td>{TASK_STATUS_LABELS[st]}</td>
                    <td className="num">{fmtNumber(by[st] ?? 0)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>

        <AgentPanel agents={s.agents} runs7d={s.runs_7d} onChanged={onChanged} />
      </div>

      <Panel title="최근 실행 기록" subtitle="에이전트가 실행을 시작(claim)했을 때만 기록됩니다. 작업 등록만으로는 실행 기록이 생기지 않습니다.">
        {s.recent_runs.length === 0 ? (
          <EmptyState title="실행 기록 없음">아직 GPT·Claude 가 작업 실행을 시작한 기록이 없습니다.</EmptyState>
        ) : (
          <div className="table-scroll">
            <table className="data-table compact">
              <thead>
                <tr>
                  <th>시작</th>
                  <th>작업</th>
                  <th>에이전트</th>
                  <th>시도</th>
                  <th>상태</th>
                  <th className="num">소요</th>
                  <th>경로</th>
                  <th>오류</th>
                </tr>
              </thead>
              <tbody>
                {s.recent_runs.map((r) => (
                  <tr key={r.id}>
                    <td className="nowrap">{fmtDateTime(r.started_at)}</td>
                    <td>
                      <Link to={`/collaboration/${r.task_id}`}>{r.task_title}</Link> {r.is_test && <Badge tone="warning">TEST</Badge>}
                    </td>
                    <td>{r.agent_name ?? '—'}</td>
                    <td>#{r.attempt_no}</td>
                    <td>
                      <Badge tone={runStatusTone(r.status)}>{label(RUN_STATUS_LABELS, r.status)}</Badge>
                    </td>
                    <td className="num">{fmtDuration(r.duration_ms)}</td>
                    <td className="small">{label(CHANNEL_LABELS, r.channel)}</td>
                    <td className="small error-cell">{r.error_code ? `${r.error_code}: ${r.error_message ?? ''}` : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </>
  );
}

function AgentPanel({ agents, runs7d, onChanged }: { agents: CollabAgentSummary[]; runs7d: CollabSummary['runs_7d']; onChanged: () => void }) {
  const { profile } = useAuth();
  const isAdmin = hasMinRole(profile, ROLE_RANK.admin);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function toggle(a: CollabAgentSummary) {
    const next = !a.is_enabled;
    const ok = window.confirm(
      next
        ? `${a.name} 의 공동 작업 참여를 허용합니다.\n허용은 "작업을 읽고 실행할 권한"이며, 자동 실행을 시작하지 않습니다.`
        : `${a.name} 의 참여를 중지합니다. 이후 이 에이전트의 작업 조회·실행·결과 등록이 즉시 거부됩니다.`,
    );
    if (!ok) return;
    setBusy(a.code);
    setErr(null);
    try {
      await setAgentEnabled(a.code, next);
      onChanged();
    } catch (e) {
      setErr((e instanceof DataError ? e : toDataError(e)).message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <Panel
      title="에이전트 현황"
      subtitle={`최근 7일 실행 ${fmtNumber(runs7d.total)}회 · 성공 ${fmtNumber(runs7d.succeeded)} · 실패/시간초과 ${fmtNumber(runs7d.failed + runs7d.timeout)}`}
    >
      {err && <div className="alert alert-error">{err}</div>}
      <table className="data-table compact">
        <thead>
          <tr>
            <th>에이전트</th>
            <th>참여</th>
            <th>상태(heartbeat)</th>
            <th className="num">담당 진행</th>
            <th className="num">완료</th>
            <th className="num">실행 횟수</th>
            {isAdmin && <th />}
          </tr>
        </thead>
        <tbody>
          {agents.map((a) => {
            const age = heartbeatAge(a.last_heartbeat_at);
            return (
              <tr key={a.code}>
                <td>
                  {a.name}
                  <div className="muted small">
                    <code>{a.code}</code> · {a.platform ?? '—'}
                  </div>
                </td>
                <td>{a.is_enabled ? <Badge tone="good">허용</Badge> : <Badge tone="offline">중지</Badge>}</td>
                <td>
                  <Badge tone={agentTone(a.status, a.is_enabled)}>{label(AGENT_STATUS_LABELS, a.status)}</Badge>
                  <div className="muted small">최근 접속 {fmtAgo(age)}</div>
                </td>
                <td className="num">{fmtNumber(a.assigned_open)}</td>
                <td className="num">{fmtNumber(a.done)}</td>
                <td className="num">{fmtNumber(a.runs_total)}</td>
                {isAdmin && (
                  <td>
                    <button className="btn btn-sm" disabled={busy === a.code} onClick={() => void toggle(a)}>
                      {a.is_enabled ? '참여 중지' : '참여 허용'}
                    </button>
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="muted small">상태는 에이전트가 직접 보낸 heartbeat 로만 바뀝니다. 참여 허용만으로 "실행 중"으로 표시되지 않습니다.</p>
    </Panel>
  );
}
