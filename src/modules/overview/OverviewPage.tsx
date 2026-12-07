import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { BarChart, LineChart } from '../../components/charts/Charts';
import { CONTENT_TYPE_COLOR, SERIES } from '../../components/charts/palette';
import { Badge, NotConnectedBadge } from '../../components/ui/Badge';
import { agentTone, integrationTone, runStatusTone, severityTone } from '../../components/ui/badgeTone';
import { EmptyState } from '../../components/ui/EmptyState';
import { Panel } from '../../components/ui/Panel';
import { PeriodFilter } from '../../components/ui/PeriodFilter';
import { StatTile } from '../../components/ui/StatTile';
import { ViewToggle, type ViewMode } from '../../components/ui/ViewToggle';
import { fmtDateTime, fmtDuration, fmtKrw, fmtNumber, fmtPercent, fmtUsd } from '../../lib/format';
import {
  AGENT_STATUS_LABELS,
  CONTENT_TYPE_LABELS,
  FINDING_CATEGORY_LABELS,
  FINDING_STATUS_LABELS,
  INTEGRATION_STATUS_LABELS,
  RUN_STATUS_LABELS,
  SEVERITY_LABELS,
  label,
} from '../../lib/labels';
import { computeRange, validateRange, type PeriodState } from '../../lib/period';
import type { DashboardOverview } from '../../types/dashboard';
import { connectedPlatformCount, isOperationallyEmpty, qualityLabels, qualityScores, trendLabels } from './transform';
import { useDashboard } from './useDashboard';

export function OverviewPage() {
  const [period, setPeriod] = useState<PeriodState>({ preset: '30d', bucket: 'day' });
  const [reloadKey, setReloadKey] = useState(0);
  const range = useMemo(() => computeRange(period), [period]);
  const rangeError = validateRange(range);
  const { data, loading, error } = useDashboard(rangeError ? null : range, period.bucket, reloadKey);

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>종합 운영 현황</h1>
          <p className="muted">콘텐츠 생산·비용·품질·에이전트·시장 모니터링 현황 (Asia/Seoul 기준)</p>
        </div>
        <button className="btn" onClick={() => setReloadKey((k) => k + 1)} disabled={loading}>
          새로고침
        </button>
      </div>

      <PeriodFilter value={period} onChange={setPeriod} error={rangeError} />

      {error && (
        <div className={`alert ${error.kind === 'schema_missing' ? 'alert-warning' : 'alert-error'}`} role="alert">
          {error.message}
        </div>
      )}
      {loading && !data && <div className="loading">불러오는 중…</div>}
      {data && <DashboardBody d={data} stale={loading} />}
    </div>
  );
}

function DashboardBody({ d, stale }: { d: DashboardOverview; stale: boolean }) {
  const empty = isOperationallyEmpty(d);
  const t = d.content_totals;
  const connected = connectedPlatformCount(d);

  return (
    <div className={stale ? 'is-stale' : ''}>
      {empty && (
        <div className="alert alert-info" role="status">
          선택한 기간에 기록된 운영 데이터가 없습니다. 모든 수치는 실제 DB 기록만 집계하며, 테스트·예시 데이터는 표시하지 않습니다.
          AI 제작·비용 수집·시장 모니터링 자동화는 아직 연동되지 않았습니다(Phase 2 이후).
        </div>
      )}

      <div className="stat-grid">
        <StatTile label="전체 콘텐츠" value={fmtNumber(t.total)} hint="기간 내 생성" />
        <StatTile label="제작 진행" value={fmtNumber(t.in_production + t.in_review + t.draft)} hint={`검수 중 ${fmtNumber(t.in_review)} · 초안 ${fmtNumber(t.draft)}`} />
        <StatTile label="완료" value={fmtNumber(t.completed)} tone={t.completed > 0 ? 'good' : 'default'} />
        <StatTile label="보류" value={fmtNumber(t.on_hold)} tone={t.on_hold > 0 ? 'warning' : 'default'} />
        <StatTile label="실패" value={fmtNumber(t.failed)} tone={t.failed > 0 ? 'critical' : 'default'} />
        <StatTile label="승인 대기" value={fmtNumber(d.pending_approvals)} hint="현재 시점" tone={d.pending_approvals > 0 ? 'warning' : 'default'} />
        <StatTile
          label="API 비용"
          value={fmtKrw(d.cost_total_krw)}
          hint={connected === 0 ? '연동된 플랫폼 없음' : `연동 플랫폼 ${connected}개`}
          tone={connected === 0 ? 'muted' : 'default'}
        />
        <StatTile
          label="품질 평균 점수"
          value={d.quality_summary.avg_score == null ? '—' : `${d.quality_summary.avg_score}점`}
          hint={`검수 ${fmtNumber(d.quality_summary.reviews)}건 · 통과율 ${fmtPercent(d.quality_summary.pass_rate)}`}
        />
      </div>

      <div className="grid-2">
        <ContentTrendPanel d={d} />
        <Panel title="콘텐츠 유형별 생산량" subtitle="기간 내 생성 기준">
          {d.content_by_type.length === 0 ? (
            <EmptyState title="데이터 없음">기간 내 생성된 콘텐츠가 없습니다.</EmptyState>
          ) : (
            <BarChart
              ariaLabel="콘텐츠 유형별 생산량 막대 그래프"
              horizontal
              labels={d.content_by_type.map((c) => label(CONTENT_TYPE_LABELS, c.content_type))}
              series={[{ label: '생산량', color: SERIES.blue, data: d.content_by_type.map((c) => c.count) }]}
              colorsPerBar={d.content_by_type.map((c) => CONTENT_TYPE_COLOR[c.content_type] ?? SERIES.blue)}
              ySuffix="건"
            />
          )}
        </Panel>
      </div>

      <div className="grid-2">
        <Panel title="플랫폼별 API 사용량 및 비용" subtitle="비용은 공급사 청구서 대사 전 추정치일 수 있음">
          <table className="data-table">
            <thead>
              <tr>
                <th>플랫폼</th>
                <th>연동 상태</th>
                <th className="num">요청 수</th>
                <th className="num">비용(원)</th>
                <th className="num">비용(USD)</th>
              </tr>
            </thead>
            <tbody>
              {d.usage_by_platform.length === 0 ? (
                <tr>
                  <td colSpan={5} className="muted center">등록된 AI 플랫폼이 없습니다.</td>
                </tr>
              ) : (
                d.usage_by_platform.map((p) => (
                  <tr key={p.platform_code}>
                    <td>{p.platform_name}</td>
                    <td>
                      <Badge tone={integrationTone(p.integration_status)}>{label(INTEGRATION_STATUS_LABELS, p.integration_status)}</Badge>
                    </td>
                    <td className="num">{fmtNumber(p.requests)}</td>
                    <td className="num">{fmtKrw(p.cost_krw)}</td>
                    <td className="num">{fmtUsd(p.cost_usd)}</td>
                  </tr>
                ))
              )}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={3}>합계</td>
                <td className="num">{fmtKrw(d.cost_total_krw)}</td>
                <td />
              </tr>
            </tfoot>
          </table>
        </Panel>
        <QualityTrendPanel d={d} />
      </div>

      <div className="grid-2">
        <Panel title="플랫폼별 품질 통과율" subtitle="결과물을 만든 플랫폼 기준">
          {d.quality_by_platform.length === 0 ? (
            <EmptyState title="데이터 없음">기간 내 품질 검수 기록이 없습니다.</EmptyState>
          ) : (
            <>
              <BarChart
                ariaLabel="플랫폼별 품질 통과율 막대 그래프"
                labels={d.quality_by_platform.map((q) => q.platform_name)}
                series={[{ label: '통과율', color: SERIES.blue, data: d.quality_by_platform.map((q) => q.pass_rate) }]}
                ySuffix="%"
                yMax={100}
                height={200}
              />
              <table className="data-table compact">
                <thead>
                  <tr>
                    <th>플랫폼</th>
                    <th className="num">검수</th>
                    <th className="num">통과</th>
                    <th className="num">통과율</th>
                  </tr>
                </thead>
                <tbody>
                  {d.quality_by_platform.map((q) => (
                    <tr key={q.platform_name}>
                      <td>{q.platform_name}</td>
                      <td className="num">{fmtNumber(q.reviews)}</td>
                      <td className="num">{fmtNumber(q.passed)}</td>
                      <td className="num">{fmtPercent(q.pass_rate)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </Panel>

        <Panel
          title="AI 에이전트 작업 상태"
          subtitle={`작업 큐: 대기 ${fmtNumber(d.task_status.queued)} · 진행 ${fmtNumber(d.task_status.in_progress)} · 승인 대기 ${fmtNumber(d.task_status.awaiting_approval)} · 보류 ${fmtNumber(d.task_status.on_hold)}`}
        >
          {d.agents.length === 0 ? (
            <EmptyState title="등록된 에이전트 없음" />
          ) : (
            <table className="data-table">
              <thead>
                <tr>
                  <th>에이전트</th>
                  <th>플랫폼</th>
                  <th>상태</th>
                  <th className="num">진행 작업</th>
                  <th>마지막 응답</th>
                </tr>
              </thead>
              <tbody>
                {d.agents.map((a) => (
                  <tr key={a.code}>
                    <td>{a.name}</td>
                    <td>{a.platform_name ?? '—'}</td>
                    <td>
                      {a.is_enabled ? (
                        <Badge tone={agentTone(a.status, a.is_enabled)}>{label(AGENT_STATUS_LABELS, a.status)}</Badge>
                      ) : (
                        <NotConnectedBadge />
                      )}
                    </td>
                    <td className="num">{fmtNumber(a.active_tasks)}</td>
                    <td>{fmtDateTime(a.last_heartbeat_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>
      </div>

      <Panel
        title="최근 작업 및 오류 기록"
        subtitle={`기간 내 실행 ${fmtNumber(d.run_summary.total)}건 · 성공 ${fmtNumber(d.run_summary.succeeded)} · 실패 ${fmtNumber(d.run_summary.failed)}`}
      >
        {d.recent_runs.length === 0 ? (
          <EmptyState title="실행 기록 없음">AI 작업 실행기가 연동되면 실행 및 오류 기록이 표시됩니다.</EmptyState>
        ) : (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>시작</th>
                  <th>작업</th>
                  <th>에이전트</th>
                  <th>상태</th>
                  <th className="num">소요</th>
                  <th>오류</th>
                </tr>
              </thead>
              <tbody>
                {d.recent_runs.map((r) => (
                  <tr key={r.id}>
                    <td className="nowrap">{fmtDateTime(r.started_at)}</td>
                    <td>{r.task_title ?? '—'}</td>
                    <td>{r.agent_name ?? '—'}</td>
                    <td>
                      <Badge tone={runStatusTone(r.status)}>{label(RUN_STATUS_LABELS, r.status)}</Badge>
                    </td>
                    <td className="num">{fmtDuration(r.duration_ms)}</td>
                    <td className="error-cell">{r.error_message ? `${r.error_code ? `[${r.error_code}] ` : ''}${r.error_message}` : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <div className="grid-2">
        <Panel
          title="시장 모니터링 발견 사항"
          subtitle={`기간 내 신규 ${fmtNumber(d.market.new_in_period)} · 미검토 ${fmtNumber(d.market.unreviewed)} · 모니터링 출처 ${fmtNumber(d.market.sources_active)}`}
          actions={d.market.sources_active === 0 ? <NotConnectedBadge text="수집기 미연동" /> : undefined}
        >
          {d.market.recent.length === 0 ? (
            <EmptyState title="발견 사항 없음">Market Radar(Phase 3)에서 출처와 발견 사항을 기록하면 표시됩니다.</EmptyState>
          ) : (
            <table className="data-table">
              <thead>
                <tr>
                  <th>발견일</th>
                  <th>제목</th>
                  <th>분류</th>
                  <th>중요도</th>
                  <th className="num">적용성</th>
                  <th className="num">예상 비용</th>
                  <th>상태</th>
                </tr>
              </thead>
              <tbody>
                {d.market.recent.map((f) => (
                  <tr key={f.id}>
                    <td className="nowrap">{fmtDateTime(f.discovered_at)}</td>
                    <td>
                      {f.title}
                      {f.source_name && <div className="muted small">{f.source_name}</div>}
                    </td>
                    <td>{label(FINDING_CATEGORY_LABELS, f.category)}</td>
                    <td>
                      <Badge tone={severityTone(f.importance)}>{label(SEVERITY_LABELS, f.importance)}</Badge>
                    </td>
                    <td className="num">{f.applicability_score ?? '—'}</td>
                    <td className="num">{fmtKrw(f.estimated_cost_krw)}</td>
                    <td>{label(FINDING_STATUS_LABELS, f.status)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>

        <Panel title="최근 알림" subtitle={`읽지 않음 ${fmtNumber(d.notifications.unread)}건`}>
          {d.notifications.recent.length === 0 ? (
            <EmptyState title="알림 없음" />
          ) : (
            <ul className="notice-list">
              {d.notifications.recent.map((n) => (
                <li key={n.id} className={n.read_at ? 'read' : ''}>
                  <Badge tone={severityTone(n.severity)}>{label(SEVERITY_LABELS, n.severity)}</Badge>
                  <span className="notice-title">{n.link_path ? <Link to={n.link_path}>{n.title}</Link> : n.title}</span>
                  <span className="muted small nowrap">{fmtDateTime(n.created_at)}</span>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>
    </div>
  );
}

function ContentTrendPanel({ d }: { d: DashboardOverview }) {
  const [mode, setMode] = useState<ViewMode>('chart');
  const labels = trendLabels(d);
  return (
    <Panel title="콘텐츠 생산 추이" subtitle="생성 건수와 그중 완료 건수" actions={<ViewToggle value={mode} onChange={setMode} />}>
      {mode === 'chart' ? (
        <LineChart
          ariaLabel="콘텐츠 생산 추이 선 그래프"
          labels={labels}
          series={[
            { label: '생성', color: SERIES.blue, data: d.content_trend.map((x) => x.created) },
            { label: '완료', color: SERIES.aqua, data: d.content_trend.map((x) => x.completed) },
          ]}
          ySuffix="건"
        />
      ) : (
        <div className="table-scroll" style={{ maxHeight: 240 }}>
          <table className="data-table compact">
            <thead>
              <tr>
                <th>구간</th>
                <th className="num">생성</th>
                <th className="num">완료</th>
              </tr>
            </thead>
            <tbody>
              {d.content_trend.map((x, i) => (
                <tr key={x.bucket}>
                  <td>{labels[i]}</td>
                  <td className="num">{fmtNumber(x.created)}</td>
                  <td className="num">{fmtNumber(x.completed)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

function QualityTrendPanel({ d }: { d: DashboardOverview }) {
  const [mode, setMode] = useState<ViewMode>('chart');
  const labels = qualityLabels(d);
  const scores = qualityScores(d);
  return (
    <Panel title="품질 검수 점수 추이" subtitle="구간별 평균 점수 (검수 없는 구간은 비움)" actions={<ViewToggle value={mode} onChange={setMode} />}>
      {d.quality_summary.reviews === 0 ? (
        <EmptyState title="데이터 없음">기간 내 품질 검수 기록이 없습니다.</EmptyState>
      ) : mode === 'chart' ? (
        <LineChart ariaLabel="품질 점수 추이 선 그래프" labels={labels} series={[{ label: '평균 점수', color: SERIES.violet, data: scores }]} yMax={100} ySuffix="점" />
      ) : (
        <div className="table-scroll" style={{ maxHeight: 240 }}>
          <table className="data-table compact">
            <thead>
              <tr>
                <th>구간</th>
                <th className="num">평균 점수</th>
                <th className="num">검수 건수</th>
              </tr>
            </thead>
            <tbody>
              {d.quality_trend.map((x, i) => (
                <tr key={x.bucket}>
                  <td>{labels[i]}</td>
                  <td className="num">{scores[i] ?? '—'}</td>
                  <td className="num">{fmtNumber(x.reviews)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}
