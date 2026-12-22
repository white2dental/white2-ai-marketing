import { useCallback, useState } from 'react';
import { Link } from 'react-router-dom';
import { hasMinRole, useAuth } from '../../auth/AuthContext';
import { Badge, NotConnectedBadge } from '../../components/ui/Badge';
import { EmptyState } from '../../components/ui/EmptyState';
import { Panel } from '../../components/ui/Panel';
import { StatTile } from '../../components/ui/StatTile';
import { fmtDateTime, fmtKrw, fmtNumber } from '../../lib/format';
import { ROLE_RANK } from '../../lib/labels';
import {
  getAutomationStatus,
  issueAgentToken,
  reconcileReservation,
  revokeAgentToken,
  runWorkerOnce,
  setAgentModel,
  setEmergencyStop,
  setSchedule,
} from '../../services/automationService';
import { toDataError } from '../../services/errors';
import { fetchServerStatus, type ServerConnections } from '../../services/systemService';
import type { AutomationStatus, TickEvent, WorkerRunResponse } from '../../types/automation';
import {
  RESERVATION_STATUS_LABELS,
  SCHEDULE_RUN_STATUS_LABELS,
  scheduleBlockLabel,
  scheduleOutcomeLabel,
  scheduleRunTone,
  scheduleState,
  TICK_STATUS_LABELS,
  TICK_TRIGGER_LABELS,
  WORKER_MODE_LABELS,
  liveBlockers,
  nextCheckLabel,
  tickTone,
  usagePct,
  validateIssueToken,
  validateModelForm,
} from './automationLogic';
import { DevIntentPanel } from './DevIntentPanel';
import { DevloopPanel } from './DevloopPanel';
import { useAsyncData } from './useAsyncData';

/** Phase 2-B: 자동 협업 엔진 관리 (실행 모드·비상 정지·비용 한도·에이전트 연결·토큰) */
export function AutomationPage() {
  const { profile } = useAuth();
  const isAdmin = hasMinRole(profile, ROLE_RANK.admin);
  const isOwner = hasMinRole(profile, ROLE_RANK.owner);
  const load = useCallback(() => getAutomationStatus(), []);
  const status = useAsyncData(load);
  const loadEnv = useCallback(() => fetchServerStatus().then((r) => r.connections ?? null).catch(() => null), []);
  const env = useAsyncData(loadEnv);
  const s = status.data;

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <p className="muted small">
            <Link to="/collaboration">← 공동 작업실</Link>
          </p>
          <h1>자동 실행 관리</h1>
          <p className="muted">서버 워커의 실행 모드, 비상 정지, 비용 한도, 에이전트 연결 상태를 확인합니다. 실제 유료 호출은 모든 설정이 갖춰진 경우에만 동작합니다.</p>
        </div>
        <div className="row-gap">
          <button className="btn" onClick={() => { status.reload(); env.reload(); }} disabled={status.loading}>
            새로고침
          </button>
        </div>
      </div>

      {status.error && (
        <div className={`alert ${status.error.kind === 'schema_missing' ? 'alert-warning' : 'alert-error'}`} role="alert">
          {status.error.kind === 'schema_missing'
            ? '자동 협업 엔진 마이그레이션(20261209000100_collab_automation.sql)이 아직 적용되지 않았습니다 — 미연동. GPT 검수와 관리자 승인 후 적용됩니다.'
            : status.error.message}
        </div>
      )}
      {status.loading && !s && <div className="loading">불러오는 중…</div>}

      {s && (
        <>
          <ModePanel s={s} conn={env.data ?? null} isAdmin={isAdmin} isOwner={isOwner} onChanged={status.reload} />
          <SchedulePanel s={s} conn={env.data ?? null} isAdmin={isAdmin} isOwner={isOwner} onChanged={status.reload} />
          {isAdmin && <DevloopPanel conn={env.data ?? null} isOwner={isOwner} />}
          {isAdmin && <DevIntentPanel isOwner={isOwner} />}
          <BudgetPanel s={s} isOwner={isOwner} onChanged={status.reload} />
          <AgentsPanel s={s} conn={env.data ?? null} isOwner={isOwner} onChanged={status.reload} />
          {s.tokens && <TokensPanel s={s} isOwner={isOwner} isAdmin={isAdmin} onChanged={status.reload} />}
          <TicksPanel s={s} />
        </>
      )}
    </div>
  );
}

function ModePanel({ s, conn, isAdmin, isOwner, onChanged }: {
  s: AutomationStatus; conn: ServerConnections | null; isAdmin: boolean; isOwner: boolean; onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [run, setRun] = useState<WorkerRunResponse | null>(null);
  const blockers = liveBlockers(s, conn);
  const w = s.worker;

  const toggleStop = async () => {
    const stop = !w.emergency_stop;
    const reason = window.prompt(stop ? '비상 정지 사유를 입력하십시오.' : '비상 정지 해제 사유를 입력하십시오 (소유자만 가능).');
    if (!reason?.trim()) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await setEmergencyStop(stop, reason.trim());
      setMsg(stop ? `비상 정지됨 (중단된 실행 ${r.aborted_ticks ?? 0}건)` : '비상 정지가 해제되었습니다.');
      onChanged();
    } catch (e) {
      setMsg(toDataError(e).message);
    } finally {
      setBusy(false);
    }
  };

  const runOnce = async () => {
    if (w.mode === 'live' && !window.confirm('실제 호출 모드입니다. 예산 한도 안에서 유료 API 가 호출될 수 있습니다. 진행하시겠습니까?')) return;
    setBusy(true);
    setMsg(null);
    setRun(null);
    try {
      setRun(await runWorkerOnce());
      onChanged();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel
      title="실행 방식과 상태"
      subtitle="작업 등록만으로는 AI 가 실행되지 않습니다. 실제 실행 기록(실행 채널)으로 구분합니다."
      actions={
        <div className="row-gap">
          {isAdmin && (
            <button className="btn" onClick={runOnce} disabled={busy || w.emergency_stop}>
              {w.mode === 'mock' ? '모의 1회 실행' : '실제 1회 실행'}
            </button>
          )}
          {(isAdmin && !w.emergency_stop) || (isOwner && w.emergency_stop) ? (
            <button className={`btn ${w.emergency_stop ? '' : 'btn-danger'}`} onClick={toggleStop} disabled={busy}>
              {w.emergency_stop ? '비상 정지 해제' : '비상 정지'}
            </button>
          ) : null}
        </div>
      }
    >
      {w.emergency_stop && (
        <div className="alert alert-error" role="alert">
          <b>비상 정지 중</b> — 모든 워커 실행과 실제 AI 호출이 차단됩니다. 해제는 소유자만 할 수 있습니다.
        </div>
      )}
      <div className="stat-grid">
        <StatTile label="수동 실행 (Supabase 연동 세션)" value={<Badge tone="good">동작</Badge>} hint="관리자가 GPT·Claude 세션에 지시" />
        <StatTile
          label="모의 실행 (서버 워커)"
          value={<Badge tone={w.mode === 'mock' ? 'info' : 'neutral'}>{w.mode === 'mock' ? '현재 모드' : '대기'}</Badge>}
          hint="테스트 작업만 · 네트워크·비용 없음"
        />
        <StatTile
          label="자동 실행 (정기 · 실제 호출)"
          value={s.schedule && s.scheduled_deployed && !s.schedule.blocked_reason && w.mode === 'live' && blockers.length === 0
            ? <Badge tone="good">동작</Badge> : <NotConnectedBadge text="미활성" />}
          hint={`실행 모드: ${WORKER_MODE_LABELS[w.mode]} · 실제 호출 스위치 ${w.enabled ? 'ON' : 'OFF'} · 정기 실행 ${s.schedule?.enabled ? 'ON' : 'OFF'}`}
        />
        <StatTile label="다음 자동 점검" value={<span className="small">{nextCheckLabel(s, fmtDateTime)}</span>} />
        <StatTile
          label="마지막 실행"
          value={s.last_tick ? <Badge tone={tickTone(s.last_tick.status)}>{TICK_STATUS_LABELS[s.last_tick.status]}</Badge> : '기록 없음'}
          hint={s.last_tick ? `${fmtDateTime(s.last_tick.started_at)} · ${WORKER_MODE_LABELS[s.last_tick.mode]}` : undefined}
        />
      </div>
      <div className={`alert ${blockers.length ? 'alert-warning' : 'alert-info'}`} role="note">
        <b>실제 유료 호출 {blockers.length ? '차단됨 (fail closed)' : '가능'}</b>
        {blockers.length > 0 && (
          <ul className="compact-list">
            {blockers.map((b) => (
              <li key={b}>{b}</li>
            ))}
          </ul>
        )}
        <div className="small muted">
          설정 변경: <Link to="/settings">운영 설정</Link> → “자동 협업 워커”, “실제 AI 호출 예산 한도”, “에이전트 API 인증 정책” (소유자).
        </div>
      </div>
      {msg && <div className="alert alert-info">{msg}</div>}
      {run && <RunResult r={run} />}
    </Panel>
  );
}

/** 실행 기록의 tick 처리 수(서버가 저장한 tick 요약) */
function tickCounts(summary: Record<string, unknown> | null | undefined): string {
  const t = summary?.tick_summary as Record<string, unknown> | null | undefined;
  if (!t) return '—';
  const n = (k: string) => Number(t[k] ?? 0);
  const parts = [`실행 ${n('executed')}`, `검수 ${n('reviewed')}`];
  if (n('failed')) parts.push(`실패 ${n('failed')}`);
  if (n('errors')) parts.push(`오류 ${n('errors')}`);
  if (n('skipped')) parts.push(`건너뜀 ${n('skipped')}`);
  if (t.deadline_hit) parts.push('일부 다음으로');
  return parts.join(' · ');
}

/** Phase 2-C 정기 자동 실행: 모든 값은 서버 기록(예약 함수 신호·실행 기록) 근거. 고정값 없음 */
function SchedulePanel({ s, conn, isAdmin, isOwner, onChanged }: {
  s: AutomationStatus; conn: ServerConnections | null; isAdmin: boolean; isOwner: boolean; onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const sc = s.schedule;
  const st = scheduleState(sc);

  const toggle = async () => {
    if (!sc) return;
    const on = !sc.enabled;
    if (on && !window.confirm('정기 자동 실행을 켭니다. 실제 호출 모드이면 예산 한도 안에서 유료 API 가 주기적으로 호출될 수 있습니다. 진행하시겠습니까?')) return;
    const reason = window.prompt(on ? '정기 실행 켜기 사유를 입력하십시오 (소유자만 가능).' : '정기 실행 끄기 사유를 입력하십시오.');
    if (!reason?.trim()) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await setSchedule(on, reason.trim());
      setMsg(r.changed ? (on ? '정기 실행을 켰습니다. 다음 5분 점검부터 적용됩니다.' : '정기 실행을 껐습니다.') : '변경 사항이 없습니다.');
      onChanged();
    } catch (e) {
      setMsg(toDataError(e).message);
    } finally {
      setBusy(false);
    }
  };

  const hb = sc?.heartbeat ?? null;
  const canToggle = sc && ((sc.enabled && isAdmin) || (!sc.enabled && isOwner));
  return (
    <Panel
      title="정기 자동 실행"
      subtitle="Netlify 예약 함수가 5분마다 점검하고, 서버가 정한 주기에 맞을 때만 서명된 1회용 트리거로 백그라운드 워커를 실행합니다."
      actions={canToggle ? (
        <button className={`btn ${sc!.enabled ? 'btn-danger' : ''}`} onClick={toggle} disabled={busy}>
          {sc!.enabled ? '정기 실행 끄기' : '정기 실행 켜기'}
        </button>
      ) : undefined}
    >
      {!sc ? (
        <EmptyState title="미연동">정기 실행 마이그레이션(20261210000100_collab_scheduler.sql)이 적용되지 않았습니다. GPT 검수와 관리자 승인 후 적용됩니다.</EmptyState>
      ) : (
        <>
          <div className="stat-grid">
            <StatTile label="상태" value={<Badge tone={st.tone}>{st.label}</Badge>}
              hint={sc.blocked_reason ? scheduleBlockLabel(sc.blocked_reason) ?? undefined : undefined} />
            <StatTile label="정기 실행 스위치" value={<Badge tone={sc.enabled ? 'good' : 'neutral'}>{sc.enabled ? 'ON' : 'OFF (기본)'}</Badge>}
              hint="켜기 소유자 · 끄기 관리자" />
            <StatTile label="실행 주기 (서버 설정)" value={sc.interval_minutes != null ? `${fmtNumber(sc.interval_minutes)}분` : '—'}
              hint={`점검 ${sc.check_every_minutes}분마다 · 주기 시작 후 첫 점검에 실행`} />
            <StatTile label="예약 함수 신호 (운영 배포)" value={hb ? <span className="small">{fmtDateTime(hb.last_seen_at)}</span> : '신호 없음'}
              hint={hb ? `마지막 판정 ${hb.last_decision === 'dispatched' ? '실행' : `건너뜀(${scheduleBlockLabel(hb.last_reason) ?? '—'})`}` : '운영 배포 후 5분 안에 표시'} />
            <StatTile label="다음 예정" value={<span className="small">{sc.next_run_at ? fmtDateTime(sc.next_run_at) : '없음'}</span>}
              hint={sc.next_run_at ? '이 시각 이후 첫 5분 점검' : '차단 사유가 해소되면 계산'} />
            <StatTile label="최근 성공 (실제 처리)" value={<span className="small">{sc.last_success ? fmtDateTime(sc.last_success.finished_at ?? sc.last_success.dispatched_at) : '기록 없음'}</span>}
              hint={sc.last_completed && sc.last_completed.id !== sc.last_success?.id
                ? `최근 완료: ${fmtDateTime(sc.last_completed.dispatched_at)} (${scheduleOutcomeLabel(sc.last_completed.summary?.outcome) ?? '—'})` : undefined} />
            <StatTile label="최근 실패" value={<span className="small">{sc.last_failure ? fmtDateTime(sc.last_failure.dispatched_at) : '기록 없음'}</span>}
              hint={scheduleBlockLabel(sc.last_failure?.reason) ?? undefined} />
            <StatTile label="트리거 서명 비밀" value={conn == null ? '확인 불가' : conn.scheduler_secret ? <Badge tone="good">설정됨</Badge> : <NotConnectedBadge text="미설정" />}
              hint="SCHEDULER_TRIGGER_SECRET (서버 전용, 32자 이상)" />
          </div>
          {sc.other_signal && (
            <p className="small muted">
              참고: 비운영 배포 신호 {fmtDateTime(sc.other_signal.last_seen_at)} ({sc.other_signal.deploy_context ?? '?'}
              {sc.other_signal.deploy_published ? ' · 게시됨' : ' · 미게시'}) — 비운영 배포에서는 실행하지 않으며 배포 확인 근거가 아닙니다.
            </p>
          )}
          <p className="small muted">
            정기 실행 OFF·모드 변경 시 이미 보낸 AI 호출의 정산·결과 기록은 마치고, 새 예약·호출·다음 단계는 하지 않습니다.
            정기 실행도 비상 정지·실제 호출 스위치·예산 한도·작업 유형 제한이 모두 적용되며, 과금이 불확실한 작업은 대사 전까지 자동으로 다시 호출하지 않습니다.
            승인이 필요한 결과는 관리자 승인 전 완료되지 않습니다.
          </p>
          {sc.recent_runs.length === 0 ? (
            <EmptyState title="정기 실행 기록 없음">정기 실행이 켜지고 운영 배포의 예약 함수가 동작하면 기록됩니다.</EmptyState>
          ) : (
            <div className="table-scroll">
              <table className="data-table compact">
                <thead>
                  <tr><th>주기 시작</th><th>상태</th><th>결과(서버 판정)</th><th>모드</th><th>처리</th><th>사유</th><th>시작 요청</th></tr>
                </thead>
                <tbody>
                  {sc.recent_runs.map((r) => (
                    <tr key={r.id}>
                      <td>{fmtDateTime(r.slot_at)}</td>
                      <td><Badge tone={scheduleRunTone(r.status)}>{SCHEDULE_RUN_STATUS_LABELS[r.status]}</Badge></td>
                      <td className="small">{scheduleOutcomeLabel(r.summary?.outcome) ?? '—'}</td>
                      <td>{WORKER_MODE_LABELS[r.mode]}</td>
                      <td className="small">{tickCounts(r.summary)}</td>
                      <td className="small">{scheduleBlockLabel(r.reason) ?? '—'}</td>
                      <td className="small">{r.start_attempts}회{r.start_attempts > 1 ? ' (재전송 거부)' : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
      {msg && <div className="alert alert-info">{msg}</div>}
    </Panel>
  );
}

function RunResult({ r }: { r: WorkerRunResponse }) {
  if (!r.ok || !r.report) return <div className="alert alert-warning">{r.message ?? r.error ?? '실행 실패'}</div>;
  if (!r.report.started) return <div className="alert alert-warning">실행하지 않음: {r.report.message ?? r.report.reason}</div>;
  return (
    <div className="alert alert-info">
      <b>
        {WORKER_MODE_LABELS[r.report.mode ?? 'mock']} 실행 {r.report.status === 'completed' ? '완료' : r.report.status}
      </b>
      <EventList events={r.report.events} />
    </div>
  );
}

const EVENT_LABELS: Record<TickEvent['kind'], string> = { executed: '실행', reviewed: '검수', skipped: '건너뜀', failed: '실패', error: '오류' };

function EventList({ events }: { events: TickEvent[] }) {
  if (!events.length) return <div className="small muted">처리할 작업이 없었습니다.</div>;
  return (
    <ul className="compact-list">
      {events.map((e, i) => (
        <li key={i}>
          <Badge tone={e.kind === 'executed' || e.kind === 'reviewed' ? 'good' : e.kind === 'skipped' ? 'neutral' : 'critical'}>{EVENT_LABELS[e.kind]}</Badge>{' '}
          {e.agent && <b>{e.agent}</b>} {e.task_id && <Link to={`/collaboration/${e.task_id}`}>작업</Link>} {e.detail}
          {e.cost_krw != null && <span className="muted"> · {fmtKrw(e.cost_krw)}</span>}
        </li>
      ))}
    </ul>
  );
}

function BudgetPanel({ s, isOwner, onChanged }: { s: AutomationStatus; isOwner: boolean; onChanged: () => void }) {
  const b = s.budget_limits;
  const monthPct = usagePct(s.spend.month_krw, s.budget_monthly.total);
  const dayPct = usagePct(s.spend.day_krw, b.daily_krw);
  const limit = (v: number | undefined) => (v ? fmtKrw(v) : '미설정');
  const reconcile = async (id: string) => {
    const amount = window.prompt('공급사 사용량 화면에서 확인한 실제 금액(원)을 입력하십시오.');
    if (amount == null) return;
    const n = Number(amount.replace(/[^0-9.]/g, ''));
    const note = window.prompt('대사 메모(확인 근거)를 입력하십시오.');
    if (!note?.trim() || !Number.isFinite(n)) return;
    try {
      await reconcileReservation(id, n, note.trim());
      onChanged();
    } catch (e) {
      window.alert(toDataError(e).message);
    }
  };
  return (
    <Panel title="비용과 한도" subtitle="실제 호출 전 예산을 원자적으로 예약하고, 응답의 실제 사용량으로 정산합니다. 과금 불확실 건은 추정액으로 계산합니다.">
      <div className="stat-grid">
        <StatTile label="이번 달 사용" value={fmtKrw(s.spend.month_krw)} hint={`월 한도 ${limit(s.budget_monthly.total)}${monthPct != null ? ` · ${monthPct}%` : ''}`}
          tone={monthPct != null && monthPct >= 80 ? 'warning' : 'default'} />
        <StatTile label="오늘 사용" value={fmtKrw(s.spend.day_krw)} hint={`일 한도 ${limit(b.daily_krw)}${dayPct != null ? ` · ${dayPct}%` : ''}`} />
        <StatTile label="작업당 / 호출당 한도" value={<span className="small">{limit(b.per_task_krw)} / {limit(b.per_call_max_krw)}</span>} hint={`환율 ${b.usd_krw_rate ? `${fmtNumber(b.usd_krw_rate)}원` : '미설정'}`} />
        <StatTile label="대사 필요 (자동 호출 차단 중)" value={fmtNumber(s.reservations.unresolved ?? s.reservations.uncertain)}
          tone={(s.reservations.unresolved ?? s.reservations.uncertain) ? 'warning' : 'default'}
          hint={`과금 불확실 ${fmtNumber(s.reservations.uncertain)}건 · 추정치 포함 이번 달 ${fmtKrw(s.spend.estimated_month_krw)}`} />
      </div>
      {s.reservations.recent.length === 0 ? (
        <EmptyState title="예산 예약 기록 없음">실제 호출이 한 번도 실행되지 않았습니다. 모의 실행은 비용 기록을 남기지 않습니다.</EmptyState>
      ) : (
        <div className="table-scroll">
          <table className="data-table compact">
            <thead>
              <tr>
                <th>시각</th>
                <th>상태</th>
                <th>용도</th>
                <th>에이전트 · 모델</th>
                <th>추정</th>
                <th>실제</th>
                <th>오류</th>
                {isOwner && <th>대사</th>}
              </tr>
            </thead>
            <tbody>
              {s.reservations.recent.map((r) => (
                <tr key={r.id}>
                  <td>{fmtDateTime(r.reserved_at)}</td>
                  <td>
                    <Badge tone={r.needs_reconcile ? 'warning' : r.status === 'committed' ? 'good' : r.status === 'uncertain' ? 'warning' : 'neutral'}>
                      {RESERVATION_STATUS_LABELS[r.status]}
                    </Badge>
                  </td>
                  <td>{r.purpose === 'execute' ? '실행' : '검수'}</td>
                  <td>
                    {r.agent} · <code>{r.model}</code>
                  </td>
                  <td>{fmtKrw(r.estimated_krw)}</td>
                  <td>{r.actual_krw == null ? '—' : fmtKrw(r.actual_krw)}</td>
                  <td>
                    {r.error_code ?? '—'}
                    {r.needs_reconcile && r.status === 'committed' ? <div className="muted small">결과 미기록 — 대사 전 재호출 안 함</div> : null}
                  </td>
                  {isOwner && (
                    <td>
                      {r.needs_reconcile ?? (r.status === 'uncertain' && !r.reconciled_at) ? (
                        <button className="btn btn-sm" onClick={() => reconcile(r.id)}>
                          실제 금액 확정
                        </button>
                      ) : r.reconciled_at ? (
                        '확정됨'
                      ) : (
                        '—'
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

function AgentsPanel({ s, conn, isOwner, onChanged }: { s: AutomationStatus; conn: ServerConnections | null; isOwner: boolean; onChanged: () => void }) {
  const connBadge = (set: boolean | undefined) =>
    conn == null || set === undefined ? <Badge tone="neutral">확인 불가</Badge> : set ? <Badge tone="good">설정됨</Badge> : <NotConnectedBadge text="연결 미설정" />;
  return (
    <Panel title="에이전트 연결" subtitle="에이전트 신원은 서버가 토큰으로 확인합니다(자기 신고 불가). 키 값은 표시하지 않고 설정 여부만 확인합니다.">
      <div className="table-scroll">
        <table className="data-table compact">
          <thead>
            <tr>
              <th>에이전트</th>
              <th>협업 참여</th>
              <th>모델(실제 호출용)</th>
              <th>API 키</th>
              <th>워커 토큰</th>
              <th>활성 토큰</th>
              <th>24시간 호출 / 실패</th>
            </tr>
          </thead>
          <tbody>
            {s.agents.map((a) => (
              <tr key={a.code}>
                <td>
                  <b>{a.name}</b> <span className="muted small">{a.code}</span>
                </td>
                <td>{a.is_enabled ? <Badge tone="good">ON</Badge> : <Badge tone="offline">OFF</Badge>}</td>
                <td>
                  {a.model ? (
                    <>
                      <code>{a.model}</code> {!a.model_enabled && <Badge tone="warning">비활성</Badge>}
                      {a.model_pricing && (
                        <div className="muted small">
                          ${a.model_pricing.input_usd} / ${a.model_pricing.output_usd} (100만 토큰, 입력/출력)
                        </div>
                      )}
                    </>
                  ) : (
                    <NotConnectedBadge text="모델 미설정" />
                  )}
                </td>
                <td>
                  {connBadge(a.platform ? conn?.providers[a.platform] : undefined)}
                  <div className="muted small">{a.platform ?? ''}</div>
                </td>
                <td>{connBadge(conn?.worker_tokens[a.code])}</td>
                <td>{fmtNumber(a.active_tokens)}</td>
                <td>
                  {fmtNumber(a.requests_24h)} / {fmtNumber(a.failed_24h)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {isOwner && <ModelForm agents={s.agents} onSaved={onChanged} />}
      {s.recent_failures.length > 0 && (
        <details>
          <summary>최근 거절·실패 요청 {s.recent_failures.length}건 (원인)</summary>
          <ul className="compact-list">
            {s.recent_failures.map((f, i) => (
              <li key={i}>
                {fmtDateTime(f.created_at)} · {f.agent ?? '알 수 없음'} · {f.action}
                {f.via ? ` (${f.via})` : ''} — <b>{f.error_code}</b> {f.error_message}
              </li>
            ))}
          </ul>
        </details>
      )}
    </Panel>
  );
}

function ModelForm({ agents, onSaved }: { agents: AutomationStatus['agents']; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  const [agent, setAgent] = useState(agents[0]?.code ?? '');
  const [modelCode, setModelCode] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [inputUsd, setInputUsd] = useState(0);
  const [outputUsd, setOutputUsd] = useState(0);
  const [enabled, setEnabled] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  if (!open)
    return (
      <div className="row-gap">
        <button className="btn btn-sm" onClick={() => setOpen(true)}>
          실제 호출 모델 지정 (소유자)
        </button>
      </div>
    );
  const save = async () => {
    const v = validateModelForm({ modelCode, inputUsd, outputUsd });
    if (v) return setErr(v);
    try {
      await setAgentModel({ agent, modelCode, displayName, inputUsdPer1m: inputUsd, outputUsdPer1m: outputUsd, enabled });
      setOpen(false);
      onSaved();
    } catch (e) {
      setErr(toDataError(e).message);
    }
  };
  return (
    <div className="form-grid">
      <p className="muted small span-2">모델 ID 와 단가는 공급사 공식 문서(가격 페이지)에서 확인한 값을 그대로 입력하십시오. 시스템은 모델 ID 를 임의로 만들지 않습니다.</p>
      <label>
        에이전트
        <select value={agent} onChange={(e) => setAgent(e.target.value)}>
          {agents.map((a) => (
            <option key={a.code} value={a.code}>
              {a.name} ({a.platform})
            </option>
          ))}
        </select>
      </label>
      <label>
        모델 ID
        <input value={modelCode} maxLength={100} onChange={(e) => setModelCode(e.target.value.trim())} placeholder="공급사 모델 ID" />
      </label>
      <label>
        표시 이름
        <input value={displayName} maxLength={100} onChange={(e) => setDisplayName(e.target.value)} />
      </label>
      <label>
        입력 단가 (USD / 100만 토큰)
        <input type="number" min={0} max={1000} step="0.01" value={inputUsd} onChange={(e) => setInputUsd(Number(e.target.value))} />
      </label>
      <label>
        출력 단가 (USD / 100만 토큰)
        <input type="number" min={0} max={1000} step="0.01" value={outputUsd} onChange={(e) => setOutputUsd(Number(e.target.value))} />
      </label>
      <label className="toggle">
        <input type="checkbox" role="switch" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        <span className="toggle-track" aria-hidden="true" />
        <span>사용 {enabled ? 'ON' : 'OFF'}</span>
      </label>
      {err && <div className="alert alert-error span-2">{err}</div>}
      <div className="row-gap span-2">
        <button className="btn btn-primary" onClick={save}>
          저장
        </button>
        <button className="btn" onClick={() => setOpen(false)}>
          취소
        </button>
      </div>
    </div>
  );
}

function TokensPanel({ s, isOwner, isAdmin, onChanged }: { s: AutomationStatus; isOwner: boolean; isAdmin: boolean; onChanged: () => void }) {
  const [agent, setAgent] = useState(s.agents[0]?.code ?? '');
  const [label, setLabel] = useState('');
  const [days, setDays] = useState(Math.min(90, s.agent_api.max_token_days));
  const [issued, setIssued] = useState<{ token: string; agent: string; expires_at: string } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const issue = async () => {
    const v = validateIssueToken(label, days, s.agent_api.max_token_days);
    if (v) return setErr(v);
    setErr(null);
    try {
      const r = await issueAgentToken(agent, label.trim(), days);
      setIssued({ token: r.token, agent: r.agent, expires_at: r.expires_at });
      setLabel('');
      onChanged();
    } catch (e) {
      setErr(toDataError(e).message);
    }
  };
  const revoke = async (id: string) => {
    const reason = window.prompt('폐기 사유를 입력하십시오.');
    if (!reason?.trim()) return;
    try {
      await revokeAgentToken(id, reason.trim());
      onChanged();
    } catch (e) {
      window.alert(toDataError(e).message);
    }
  };
  const tokens = s.tokens ?? [];
  return (
    <Panel title="에이전트 토큰" subtitle={`DB 에는 해시만 저장됩니다. 에이전트당 활성 토큰 최대 2개(교체용). 검증된 신원 강제: ${s.agent_api.require_verified_identity ? 'ON' : 'OFF'}`}>
      {issued && (
        <div className="alert alert-warning" role="alert">
          <b>{issued.agent} 토큰 — 지금 한 번만 표시됩니다.</b> 서버 환경변수(비밀 값)에만 저장하고 채팅·문서·저장소에 붙여 넣지 마십시오.
          <div className="token-box">
            <code>{issued.token}</code>{' '}
            <button className="btn btn-sm" onClick={() => void navigator.clipboard?.writeText(issued.token)}>
              복사
            </button>{' '}
            <button className="btn btn-sm" onClick={() => setIssued(null)}>
              닫기
            </button>
          </div>
          <div className="small">만료: {fmtDateTime(issued.expires_at)}</div>
        </div>
      )}
      {isOwner && (
        <div className="row-gap">
          <select aria-label="토큰 발급 에이전트" value={agent} onChange={(e) => setAgent(e.target.value)}>
            {s.agents.map((a) => (
              <option key={a.code} value={a.code}>
                {a.name}
              </option>
            ))}
          </select>
          <input aria-label="토큰 용도" placeholder="용도 (예: Netlify 워커)" value={label} maxLength={100} onChange={(e) => setLabel(e.target.value)} />
          <span className="input-unit">
            <input aria-label="유효 기간" type="number" min={1} max={s.agent_api.max_token_days} value={days} onChange={(e) => setDays(Number(e.target.value))} />
            <span className="unit">일</span>
          </span>
          <button className="btn btn-primary" onClick={issue}>
            토큰 발급
          </button>
        </div>
      )}
      {err && <div className="alert alert-error">{err}</div>}
      {tokens.length === 0 ? (
        <EmptyState title="발급된 토큰 없음">토큰이 없으면 서버 워커·에이전트 API 를 사용할 수 없습니다(연결 미설정).</EmptyState>
      ) : (
        <div className="table-scroll">
          <table className="data-table compact">
            <thead>
              <tr>
                <th>에이전트</th>
                <th>용도</th>
                <th>식별</th>
                <th>상태</th>
                <th>만료</th>
                <th>마지막 사용</th>
                <th>사용</th>
                {isAdmin && <th />}
              </tr>
            </thead>
            <tbody>
              {tokens.map((t) => {
                const expired = new Date(t.expires_at).getTime() <= new Date(s.generated_at).getTime();
                return (
                  <tr key={t.id}>
                    <td>{t.agent}</td>
                    <td>{t.label}</td>
                    <td>
                      <code>{t.token_prefix}…</code>
                    </td>
                    <td>{t.revoked_at ? <Badge tone="offline">폐기</Badge> : expired ? <Badge tone="warning">만료</Badge> : <Badge tone="good">활성</Badge>}</td>
                    <td>{fmtDateTime(t.expires_at)}</td>
                    <td>{fmtDateTime(t.last_used_at)}</td>
                    <td>{fmtNumber(t.use_count)}</td>
                    {isAdmin && (
                      <td>
                        {!t.revoked_at && (
                          <button className="btn btn-sm btn-danger" onClick={() => revoke(t.id)}>
                            폐기
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

function TicksPanel({ s }: { s: AutomationStatus }) {
  return (
    <Panel title="워커 실행 기록" subtitle="실행(tick)마다 처리·검수·건너뜀·실패 건수와 원인을 기록합니다.">
      {s.recent_ticks.length === 0 ? (
        <EmptyState title="실행 기록 없음">서버 워커가 아직 실행되지 않았습니다.</EmptyState>
      ) : (
        <div className="table-scroll">
          <table className="data-table compact">
            <thead>
              <tr>
                <th>시작</th>
                <th>방식</th>
                <th>모드</th>
                <th>상태</th>
                <th>실행 / 검수 / 건너뜀 / 실패</th>
                <th>원인·내역</th>
              </tr>
            </thead>
            <tbody>
              {s.recent_ticks.map((t) => (
                <tr key={t.id}>
                  <td>{fmtDateTime(t.started_at)}</td>
                  <td>{TICK_TRIGGER_LABELS[t.trigger]}</td>
                  <td>{WORKER_MODE_LABELS[t.mode]}</td>
                  <td>
                    <Badge tone={tickTone(t.status)}>{TICK_STATUS_LABELS[t.status]}</Badge>
                  </td>
                  <td>
                    {t.summary.executed ?? 0} / {t.summary.reviewed ?? 0} / {t.summary.skipped ?? 0} / {(t.summary.failed ?? 0) + (t.summary.errors ?? 0)}
                  </td>
                  <td>
                    {t.error && <div className="small">{t.error}</div>}
                    {t.summary.events && t.summary.events.length > 0 && (
                      <details>
                        <summary className="small">내역 {t.summary.events.length}건</summary>
                        <EventList events={t.summary.events} />
                      </details>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}
