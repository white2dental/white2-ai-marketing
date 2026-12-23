import { useCallback, useState } from 'react';
import { Badge, NotConnectedBadge } from '../../components/ui/Badge';
import { EmptyState } from '../../components/ui/EmptyState';
import { Panel } from '../../components/ui/Panel';
import { StatTile } from '../../components/ui/StatTile';
import { fmtDateTime, fmtKrw, fmtNumber } from '../../lib/format';
import { getDevloopStatus, issueDevloopToken, revokeDevloopToken, updateDevloop, type DevloopStatus } from '../../services/automationService';
import { toDataError } from '../../services/errors';
import type { ServerConnections } from '../../services/systemService';
import { useAsyncData } from './useAsyncData';

const BLOCK_LABELS: Record<string, string> = {
  DEVLOOP_DISABLED: '꺼짐(기본)',
  DEVLOOP_EMERGENCY_STOP: '개발 자동화 비상 정지',
  WORKER_EMERGENCY_STOP: '자동 협업 비상 정지',
};
const DISPATCH_LABELS: Record<string, string> = {
  pending: '발사 대기', fired: '실행기 호출됨', claimed: '개발 중', done: '종료', expired: '점유 없음(회수)', failed: '호출 실패', cancelled: '취소',
};
const REVIEW_LABELS: Record<string, string> = {
  started: '검수 시작', reserved: '예산 예약', dispatched: '검수 호출 중', passed: '통과', failed: '불합격(재작업)',
  stale: '커밋·PR 변경(보류)', blocked: '차단(보류)', error: '오류', cancelled: '작업 변경', superseded: '새 지시로 재검수', deferred: 'CI 대기',
};
const tone = (s: string) => (['passed', 'done', 'claimed'].includes(s) ? 'good' : ['failed', 'stale', 'blocked', 'error', 'expired'].includes(s) ? 'warning' : 'neutral');

/** 개발 협업 자동화(dev loop): Claude Code 자동 개발 → GPT 독립 검수 → 자동 재작업 → 관리자 승인 대기 */
export function DevloopPanel({ conn, isOwner }: { conn: ServerConnections | null; isOwner: boolean }) {
  const load = useCallback(() => getDevloopStatus(), []);
  const st = useAsyncData(load);
  const [msg, setMsg] = useState<string | null>(null);
  const [issued, setIssued] = useState<{ token: string; expires_at: string } | null>(null);
  const d: DevloopStatus | null = st.data;

  const change = async (patch: Parameters<typeof updateDevloop>[0], confirmText: string | null, done: string) => {
    if (confirmText && !window.confirm(confirmText)) return;
    const reason = window.prompt('변경 사유를 입력하십시오.');
    if (!reason?.trim()) return;
    try {
      const r = await updateDevloop(patch, reason.trim());
      setMsg(r.changed ? done : '변경 사항이 없습니다.');
      st.reload();
    } catch (e) {
      setMsg(toDataError(e).message);
    }
  };
  const issue = async () => {
    const label = window.prompt('토큰 용도 (예: Claude Code 예약 작업)');
    if (!label?.trim()) return;
    try {
      const r = await issueDevloopToken(label.trim(), 30);
      setIssued({ token: r.token, expires_at: r.expires_at });
      st.reload();
    } catch (e) {
      setMsg(toDataError(e).message);
    }
  };
  const revoke = async (id: string) => {
    const reason = window.prompt('폐기 사유를 입력하십시오.');
    if (!reason?.trim()) return;
    try {
      await revokeDevloopToken(id, reason.trim());
      st.reload();
    } catch (e) {
      setMsg(toDataError(e).message);
    }
  };

  if (st.error) {
    return (
      <Panel title="개발 협업 자동화">
        <EmptyState title="미연동">
          {st.error.kind === 'schema_missing'
            ? '개발 협업 자동화 마이그레이션(20261212000100_dev_loop.sql)이 적용되지 않았습니다. GPT 검수와 관리자 승인 후 적용됩니다.'
            : st.error.message}
        </EmptyState>
      </Panel>
    );
  }
  if (!d) return <Panel title="개발 협업 자동화"><div className="loading">불러오는 중…</div></Panel>;
  const s = d.settings;
  // 만료 여부는 서버 시각 기준이 아니라 목록 표시용(만료 토큰은 서버가 거부)
  const activeTokens = d.tokens.filter((t) => !t.revoked_at);

  return (
    <Panel
      title="개발 협업 자동화"
      subtitle="GPT 가 등록한 개발 작업(input.devloop=true)을 Claude Code 실행기가 격리 브랜치에서 개발 → GPT 가 같은 커밋을 독립 검수 → 불합격이면 자동 재작업(최대 2회) → 통과하면 관리자 승인 대기."
      actions={
        <div className="row-gap">
          {s.enabled && !s.emergency_stop && (
            <button className="btn btn-danger" onClick={() => change({ emergency_stop: true }, null, '비상 정지했습니다. 새 발사·점유·검수 호출이 멈춥니다.')}>비상 정지</button>
          )}
          {s.enabled ? (
            <button className="btn" onClick={() => change({ enabled: false }, null, '개발 자동화를 껐습니다.')}>끄기</button>
          ) : isOwner && (
            <button className="btn" onClick={() => change({ enabled: true },
              '개발 자동화를 켭니다. 실행기(Claude Code 예약 작업)가 구독 사용량을 쓰며, 실제 검수 모드이면 예산 한도 안에서 검수 API 가 호출됩니다. 진행하시겠습니까?',
              '개발 자동화를 켰습니다. 다음 5분 점검부터 적용됩니다.')}>켜기</button>
          )}
          {isOwner && s.emergency_stop && (
            <button className="btn" onClick={() => change({ emergency_stop: false }, '비상 정지를 해제합니다.', '비상 정지를 해제했습니다.')}>정지 해제</button>
          )}
          {isOwner && (
            <button className="btn" onClick={() => change(
              s.review_mode === 'mock'
                ? (s.ci_required ? { review_mode: 'live' } : { review_mode: 'live', allow_self_reported_tests: true })
                : { review_mode: 'mock' },
              s.review_mode === 'mock'
                ? (s.ci_required
                    ? '실제 검수로 바꿉니다. 운영 작업만 대상이 되며 검수 1회마다 예산 원장에 비용이 기록됩니다.'
                    : '실제 검수로 바꿉니다. CI 강제가 꺼져 있어 테스트 결과는 실행기 자기보고로만 확인됩니다(관리자 명시 허용으로 기록). 검수 1회마다 비용이 기록됩니다. 진행하시겠습니까?')
                : '모의 검수로 바꿉니다(테스트 작업만 대상).',
              '검수 모드를 바꿨습니다.')}>{s.review_mode === 'mock' ? '실제 검수로 전환' : '모의 검수로 전환'}</button>
          )}
          {isOwner && (
            <button className="btn" onClick={() => change(
              s.ci_required ? (s.review_mode === 'live' ? { ci_required: false, allow_self_reported_tests: true } : { ci_required: false }) : { ci_required: true },
              s.ci_required
                ? 'CI 강제를 끕니다. 테스트 결과는 실행기 자기보고로만 확인됩니다' + (s.review_mode === 'live' ? '(실제 검수 중이므로 자기보고 명시 허용으로 기록)' : '') + '. 진행하시겠습니까?'
                : 'CI 강제를 켭니다. 같은 커밋의 GitHub Actions devloop-ci 성공(워크플로 정의가 main 과 같을 때)이 있어야 검수가 진행됩니다.',
              'CI 설정을 바꿨습니다.')}>{s.ci_required ? 'CI 강제 끄기' : 'CI 강제 켜기'}</button>
          )}
          {isOwner && d.alerts && (
            <button className="btn" onClick={() => change(
              s.auto_approve_low_risk ? { auto_approve_low_risk: false, auto_merge_low_risk: false } : { auto_approve_low_risk: true, auto_approve_scope: 'reviewed' },
              s.auto_approve_low_risk ? null
                : 'Claude 가 만들고 GPT 가 검수해 통과한 변경(CI 통과·차단 결함 0건)을 관리자 승인 없이 완료 처리합니다. 승인 장치·로그인·권한·예산·배포 설정 변경만 관리자에게 올라옵니다. 진행하시겠습니까?',
              '두 AI 승인 설정을 바꿨습니다.')}>{s.auto_approve_low_risk ? '두 AI 승인 끄기' : '두 AI 승인 켜기'}</button>
          )}
          {isOwner && s.auto_approve_low_risk && (
            <button className="btn" onClick={() => change({ auto_merge_low_risk: !s.auto_merge_low_risk },
              s.auto_merge_low_risk ? null
                : '자동 승인된 변경을 main 에 자동 병합합니다. Netlify 자동 게시가 잠겨 있지 않으면 운영 사이트에 바로 게시됩니다. 잠금을 확인하셨습니까?',
              '자동 병합 설정을 바꿨습니다.')}>{s.auto_merge_low_risk ? '자동 병합 끄기' : '자동 병합 켜기'}</button>
          )}
        </div>
      }
    >
      {d.alerts && d.alerts.length > 0 && (
        <div className="alert alert-warning" role="alert">
          <b>개발 정체 경보</b>
          <ul>{d.alerts.map((a) => <li key={a.code}>{a.why} · {fmtNumber(a.count)}건</li>)}</ul>
        </div>
      )}
      <div className="stat-grid">
        <StatTile label="상태" value={<Badge tone={d.block_reason || conn?.devloop?.routine === false ? 'neutral' : 'good'}>
            {d.block_reason ? BLOCK_LABELS[d.block_reason] ?? d.block_reason : conn?.devloop?.routine === false ? '켜짐 · 실행기 미연동' : '동작 중'}</Badge>}
          hint="켜기·실제 검수 전환 소유자 · 끄기·비상 정지 관리자" />
        <StatTile label="검수 모드" value={<span className="small">{s.review_mode === 'mock' ? '모의 (테스트 작업만)' : '실제 (운영 작업만)'}</span>}
          hint={`통과 기준 ${s.pass_score}점${d.alerts ? `(저위험 ${Math.min(s.pass_score, s.low_risk_pass_score ?? 85)}점)` : ''} · 테스트 증거 ${s.ci_required ? 'CI 필수' : s.allow_self_reported_tests ? '자기보고(명시 허용)' : '자기보고'}`} />
        <StatTile label="승인 방식" value={<span className="small">{!s.auto_approve_low_risk ? '관리자 승인' : s.auto_approve_scope === 'reviewed' ? '두 AI 승인' : '저위험만 자동'}</span>}
          hint={s.auto_merge_low_risk ? '자동 병합 켜짐' : '자동 병합 꺼짐'} />
        <StatTile label="실행기 연결" value={conn?.devloop == null ? '확인 불가' : conn.devloop.routine ? <Badge tone="good">설정됨</Badge> : <NotConnectedBadge text="미연동" />}
          hint="Claude Code 예약 작업 API 트리거 (서버 전용)" />
        <StatTile label="GitHub 읽기" value={conn?.devloop == null ? '확인 불가' : conn.devloop.github ? <Badge tone="good">설정됨</Badge> : <NotConnectedBadge text="미연동" />}
          hint={`${s.repo} · 같은 커밋 diff 검수용`} />
        <StatTile label="실행기 토큰" value={activeTokens.length ? <Badge tone="good">활성 {activeTokens.length}</Badge> : <NotConnectedBadge text="없음" />}
          hint="클라우드 환경 네트워크 비밀에만 저장" />
        <StatTile label="진행 중 작업" value={fmtNumber(d.open_tasks)} hint={`브리지 호출 24시간 ${fmtNumber(d.requests_24h)}회 · 거부 ${fmtNumber(d.failed_requests_24h)}회`} />
      </div>

      {issued && (
        <div className="alert alert-warning" role="alert">
          <b>실행기 토큰 — 지금 한 번만 표시됩니다.</b> Claude Code 클라우드 환경의 "네트워크 비밀"(호스트: 운영 사이트 도메인)에만 붙여 넣고
          채팅·문서·저장소에는 붙여 넣지 마십시오.
          <div className="token-box">
            <code>{issued.token}</code>{' '}
            <button className="btn btn-sm" onClick={() => void navigator.clipboard?.writeText(issued.token)}>복사</button>{' '}
            <button className="btn btn-sm" onClick={() => setIssued(null)}>닫기</button>
          </div>
          <div className="small">만료: {fmtDateTime(issued.expires_at)}</div>
        </div>
      )}
      <div className="row-gap">
        {isOwner && <button className="btn" onClick={issue}>실행기 토큰 발급</button>}
        {d.tokens.filter((t) => !t.revoked_at).map((t) => (
          <span key={t.id} className="small">
            <code>{t.prefix}…</code> {t.label} · 만료 {fmtDateTime(t.expires_at)} · 사용 {fmtNumber(t.use_count)}회{' '}
            <button className="btn btn-sm btn-danger" onClick={() => revoke(t.id)}>폐기</button>
          </span>
        ))}
      </div>

      <h3 className="small">최근 실행기 호출</h3>
      {d.dispatches.length === 0 ? (
        <EmptyState title="기록 없음">개발 작업이 등록되고 자동화가 켜지면 기록됩니다.</EmptyState>
      ) : (
        <div className="table-scroll">
          <table className="data-table compact">
            <thead><tr><th>작업</th><th>시도·발사</th><th>상태</th><th>호출</th><th>세션</th><th>오류</th></tr></thead>
            <tbody>
              {d.dispatches.map((x) => (
                <tr key={x.id}>
                  <td>{x.title}</td>
                  <td>{x.attempt_no}·{x.fire_no}</td>
                  <td><Badge tone={tone(x.status)}>{DISPATCH_LABELS[x.status] ?? x.status}</Badge></td>
                  <td className="small">{fmtDateTime(x.fired_at ?? x.created_at)}</td>
                  <td className="small">{x.session_url ? <a href={x.session_url} target="_blank" rel="noreferrer">열기</a> : '—'}</td>
                  <td className="small">{x.error ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h3 className="small">최근 검수</h3>
      {d.reviews.length === 0 ? (
        <EmptyState title="기록 없음">결과가 제출되면 GPT 가 같은 커밋을 검수합니다.</EmptyState>
      ) : (
        <div className="table-scroll">
          <table className="data-table compact">
            <thead><tr><th>작업</th><th>시도</th><th>커밋</th><th>모드</th><th>결과</th><th>점수</th><th>비용</th><th>PR</th></tr></thead>
            <tbody>
              {d.reviews.map((r) => (
                <tr key={r.id}>
                  <td>{r.title}</td>
                  <td>{r.attempt_no}</td>
                  <td><code>{r.head_sha.slice(0, 10)}</code></td>
                  <td>{r.mode === 'mock' ? '모의' : '실제'}</td>
                  <td><Badge tone={tone(r.status)}>{REVIEW_LABELS[r.status] ?? r.status}</Badge>{r.error_code ? <span className="small muted"> {r.error_code}</span> : null}</td>
                  <td>{r.score ?? '—'}</td>
                  <td>{r.actual_krw != null ? fmtKrw(r.actual_krw) : '—'}</td>
                  <td className="small">{r.pr_url ? <a href={r.pr_url} target="_blank" rel="noreferrer">열기</a> : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="small muted">
        운영 DB 변경·배포·유료 호출·발행은 이 자동화가 하지 않습니다. 두 AI 승인을 켜면 통과한 변경은 자동 완료되고, 승인 장치·로그인·권한·예산·배포 설정 변경만 관리자에게 올라옵니다.
        커밋이 바뀌었거나(stale), 과금이 불확실하거나, 실행기가 응답하지 않으면 작업을 보류하고 관리자 판단을 기다립니다.
      </p>
      {msg && <div className="alert alert-info">{msg}</div>}
    </Panel>
  );
}
