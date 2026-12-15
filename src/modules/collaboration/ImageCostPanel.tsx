import { useCallback, useState } from 'react';
import { Badge, NotConnectedBadge } from '../../components/ui/Badge';
import { EmptyState } from '../../components/ui/EmptyState';
import { Panel } from '../../components/ui/Panel';
import { StatTile } from '../../components/ui/StatTile';
import { fmtDateTime, fmtKrw, fmtNumber } from '../../lib/format';
import { imageCostLimitsMissing, IMAGE_COST_REASON_LABELS, IMAGE_COST_STATUS_LABELS } from '../../lib/imageCost';
import { getImageCostStatus, setImageCostEmergencyStop, type ImageCostStatus } from '../../services/automationService';
import { toDataError } from '../../services/errors';
import { useAsyncData } from './useAsyncData';

const label = (code: string | null | undefined) => (code ? IMAGE_COST_REASON_LABELS[code] ?? code : '—');
const tone = (s: string) => (s === 'committed' ? 'good' : s === 'uncertain' ? 'warning' : 'neutral');

/** 이미지 생성 비용 가드: 실제 기록·차단 사유·미연동만 표시 */
export function ImageCostPanel({ isOwner }: { isOwner: boolean }) {
  const load = useCallback(() => getImageCostStatus(), []);
  const st = useAsyncData(load);
  const [msg, setMsg] = useState<string | null>(null);
  const d: ImageCostStatus | null = st.data;

  const toggleStop = async (stop: boolean) => {
    const reason = window.prompt(stop ? '이미지 비상 정지 사유를 입력하십시오.' : '비상 정지 해제 사유를 입력하십시오.');
    if (!reason?.trim()) return;
    try {
      const r = await setImageCostEmergencyStop(stop, reason.trim());
      setMsg(!r.changed ? '변경 사항이 없습니다.' : stop ? `이미지 비상 정지했습니다. 호출 전 예약 ${fmtNumber(r.released ?? 0)}건을 해제했습니다.` : '비상 정지를 해제했습니다.');
      st.reload();
    } catch (e) {
      setMsg(toDataError(e).message);
    }
  };

  if (st.error) {
    return (
      <Panel title="이미지 생성 비용 가드">
        <EmptyState title="미연동">
          {st.error.kind === 'schema_missing'
            ? '이미지 비용 가드 마이그레이션(20261215000100_image_cost_guard.sql)이 적용되지 않았습니다. GPT 검수와 관리자 승인 후 적용됩니다.'
            : st.error.message}
        </EmptyState>
      </Panel>
    );
  }
  if (!d) return <Panel title="이미지 생성 비용 가드"><div className="loading">불러오는 중…</div></Panel>;
  const s = d.settings;
  const missing = imageCostLimitsMissing(s);
  const currentPrices = d.prices.filter((p) => !p.retired_at);

  return (
    <Panel
      title="이미지 생성 비용 가드"
      subtitle="이미지 전용 예약 → 호출 직전 재확인 → 정산·대사(텍스트 예산과 별도). 단가·한도 미설정, 과금 불확실 미대사면 차단."
      actions={
        <div className="row-gap">
          {!s.emergency_stop && <button className="btn btn-danger" onClick={() => toggleStop(true)}>이미지 비상 정지</button>}
          {isOwner && s.emergency_stop && <button className="btn" onClick={() => toggleStop(false)}>정지 해제</button>}
        </div>
      }
    >
      {msg && <div className="alert alert-info" role="status">{msg}</div>}
      <div className="stat-grid">
        <StatTile label="상태" value={<Badge tone={d.block_reason ? 'neutral' : 'good'}>{d.block_reason ? label(d.block_reason) : '예약 가능'}</Badge>}
          hint="설정 image.cost_guard(소유자)" />
        <StatTile label="이미지 공급사" value={d.provider_connected ? <Badge tone="good">연결됨</Badge> : <NotConnectedBadge text="미연동" />}
          hint="연동·키 등록은 별도 승인" />
        <StatTile label="등록 단가" value={currentPrices.length ? fmtNumber(currentPrices.length) : <NotConnectedBadge text="없음" />}
          hint="미등록 조건은 차단" />
        <StatTile label="한도" value={missing.length ? <Badge tone="warning">미설정 {missing.length}</Badge> : <Badge tone="good">설정됨</Badge>}
          hint={missing.length ? `미설정: ${missing.join(', ')}` : `1회 ${fmtKrw(s.per_call_max_krw)} · 작업 ${fmtKrw(s.per_job_krw)} · 일 ${fmtKrw(s.daily_krw)} · 월 ${fmtKrw(s.monthly_krw)}`} />
        <StatTile label="이번 달 이미지 지출" value={fmtKrw(d.spend.month_krw)} hint={`오늘 ${fmtKrw(d.spend.today_krw)} · 기록 기준(진행 중 예약은 최대 비용)`} />
        <StatTile label="대사 필요" value={d.unresolved_uncertain ? <Badge tone="warning">{fmtNumber(d.unresolved_uncertain)}건</Badge> : fmtNumber(0)}
          hint={`호출 중 ${fmtNumber(d.in_flight)}건 · 불확실 과금은 같은 공급사 재호출 차단`} />
      </div>

      <h3 className="small">단가표</h3>
      {d.prices.length === 0 ? (
        <EmptyState title="등록된 단가 없음">공식 가격 문서 확인 후 소유자가 등록합니다. 그 전에는 예약되지 않습니다.</EmptyState>
      ) : (
        <div className="table-scroll">
          <table className="data-table compact">
            <thead><tr><th>공급사·모델</th><th>크기·품질</th><th>과금 단위</th><th>단가</th><th>버전</th><th>출처 확인</th><th>상태</th></tr></thead>
            <tbody>
              {d.prices.map((p) => (
                <tr key={p.id}>
                  <td>{p.provider} · {p.model_code}</td>
                  <td>{p.size} · {p.quality}</td>
                  <td>{p.billing_unit}</td>
                  <td className="small"><code>{JSON.stringify(p.price)}</code> {p.currency}</td>
                  <td>{p.price_version}</td>
                  <td className="small"><a href={p.source_url} target="_blank" rel="noreferrer">{p.source_checked_on}</a></td>
                  <td>{p.retired_at ? <Badge tone="neutral">폐기</Badge> : <Badge tone="good">현재</Badge>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h3 className="small">최근 예약·정산</h3>
      {d.reservations.length === 0 ? (
        <EmptyState title="기록 없음">예약이 생기면 실제 기록만 표시합니다.</EmptyState>
      ) : (
        <div className="table-scroll">
          <table className="data-table compact">
            <thead><tr><th>예약</th><th>공급사·모델</th><th>장수</th><th>상태</th><th>최대</th><th>실제</th><th>사유</th><th>대사</th></tr></thead>
            <tbody>
              {d.reservations.map((r) => (
                <tr key={r.id}>
                  <td className="small">{fmtDateTime(r.reserved_at)}</td>
                  <td>{r.provider} · {r.model_code} <span className="small muted">{r.price_version}</span></td>
                  <td>{fmtNumber(r.image_count)}</td>
                  <td><Badge tone={tone(r.status)}>{IMAGE_COST_STATUS_LABELS[r.status] ?? r.status}</Badge>{r.over_estimate ? <span className="small muted"> 추정 초과</span> : null}</td>
                  <td>{fmtKrw(r.max_krw)}</td>
                  <td>{r.actual_krw == null ? '—' : fmtKrw(r.actual_krw)}</td>
                  <td className="small">{label(r.error_code)}</td>
                  <td className="small">{r.reconciled_at ? fmtDateTime(r.reconciled_at) : r.status === 'uncertain' ? '필요' : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h3 className="small">최근 차단 사유</h3>
      {d.recent_denials.length === 0 ? (
        <EmptyState title="기록 없음">차단이 생기면 사유가 표시됩니다.</EmptyState>
      ) : (
        <ul className="small">
          {d.recent_denials.map((x, i) => (
            <li key={i}>{fmtDateTime(x.at)} · {x.action === 'image_cost.dispatch_denied' ? '호출 직전' : '예약'} · {label(x.reason)}{x.provider ? ` · ${x.provider}` : ''}</li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
