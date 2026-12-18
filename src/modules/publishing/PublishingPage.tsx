import { useCallback, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Badge, NotConnectedBadge } from '../../components/ui/Badge';
import { EmptyState } from '../../components/ui/EmptyState';
import { Panel } from '../../components/ui/Panel';
import { fmtDateTime } from '../../lib/format';
import * as Q from '../../lib/publishing/queue';
import { listPublishQueue } from '../../services/publishingService';
import { useAsyncData } from '../collaboration/useAsyncData';

const STATES = Object.keys(Q.QUEUE_STATE_LABELS) as Q.QueueState[];

export function PublishingPage() {
  const q = useAsyncData(useCallback(() => listPublishQueue(), []));
  const [f, setF] = useState<Q.QueueFilter>({ channel: 'all', state: 'all' });
  const items = useMemo(() => Q.filterQueue(q.data ?? [], f), [q.data, f]);
  const n = Q.countByState(q.data ?? []);

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>SNS 발행 관리</h1>
          <p className="muted">승인 매니페스트 기반 발행 준비 데이터(읽기 전용)</p>
        </div>
        <button className="btn" onClick={q.reload} disabled={q.loading}>새로고침</button>
      </div>
      <div className="alert alert-info">
        SNS 실제 게시·예약 게시는 <b>미연동</b>입니다. 아래는 <b>발행 준비 데이터</b>로, 어떤 항목도 게시되지 않았고 예정 시각에 자동 게시되지 않습니다.
      </div>
      <Panel title="채널 연결" subtitle="우선: Instagram → Facebook 페이지 → Threads (공식 API, 별도 승인 후)">
        <div className="row-gap">
          {Q.CHANNEL_ORDER.map((c) => (
            <span key={c} className="row-gap">{Q.PUBLISH_CHANNEL_LABELS[c]}{Q.CHANNEL_CONNECTIONS[c] === 'not_connected' && <NotConnectedBadge />}</span>
          ))}
        </div>
      </Panel>
      {q.error && (
        <div className={`alert ${q.error.kind === 'schema_missing' ? 'alert-warning' : 'alert-error'}`} role="alert">
          발행 준비 목록을 불러오지 못했습니다: {q.error.message}
        </div>
      )}
      <Panel
        title="발행 준비 목록"
        subtitle={`준비 ${n.ready} · 승인 철회 ${n.withdrawn} · 취소 ${n.cancelled}`}
        actions={
          <div className="row-gap">
            <select aria-label="채널 필터" value={f.channel} onChange={(e) => setF({ ...f, channel: e.target.value as Q.QueueFilter['channel'] })}>
              <option value="all">채널 전체</option>
              {Q.CHANNEL_ORDER.map((c) => <option key={c} value={c}>{Q.PUBLISH_CHANNEL_LABELS[c]}</option>)}
            </select>
            <select aria-label="상태 필터" value={f.state} onChange={(e) => setF({ ...f, state: e.target.value as Q.QueueFilter['state'] })}>
              <option value="all">상태 전체</option>
              {STATES.map((s) => <option key={s} value={s}>{Q.QUEUE_STATE_LABELS[s]}</option>)}
            </select>
          </div>
        }
      >
        {q.loading && !q.data && <div className="loading">불러오는 중…</div>}
        {q.data?.length === 0 && <EmptyState title="발행 준비 데이터가 없습니다" />}
        {!!q.data?.length && !items.length && <EmptyState title="조건에 맞는 항목이 없습니다" />}
        {items.length > 0 && (
          <div className="table-scroll">
            <table className="data-table">
              <thead><tr><th>콘텐츠</th><th>채널</th><th>계정 표시명</th><th>예정(계획)</th><th>상태</th><th>작성</th></tr></thead>
              <tbody>
                {items.map((i) => (
                  <tr key={i.id}>
                    <td><Link to={`/content-studio/${i.contentId}`}>{i.contentTitle}</Link>{i.branch && <div className="muted small">{i.branch}</div>}</td>
                    <td>{Q.PUBLISH_CHANNEL_LABELS[i.channel] ?? i.channel}</td>
                    <td>{i.account}</td>
                    <td>{i.scheduledAt ? fmtDateTime(i.scheduledAt) : <span className="muted">미정</span>}</td>
                    <td><Badge tone={Q.QUEUE_STATE_TONES[i.state]}>{Q.QUEUE_STATE_LABELS[i.state]}</Badge></td>
                    <td className="muted small">{fmtDateTime(i.createdAt)}</td>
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
