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
  const [limit, setLimit] = useState(Q.PAGE_SIZE);
  const q = useAsyncData(useCallback(() => listPublishQueue(limit), [limit]));
  const [f, setF] = useState<Q.QueueFilter>({ channel: 'all', state: 'all' });
  const all = q.data?.items;
  const items = useMemo(() => Q.filterQueue(all ?? [], f), [all, f]);
  const n = Q.countByState(all ?? []);
  const scope = q.data ? Q.scopeNote(q.data.items.length, q.data.hasMore) : '';

  return (
    <div className="page">
      <div className="page-head">
        <h1>SNS 발행 관리</h1>
        <button className="btn" onClick={q.reload} disabled={q.loading}>새로고침</button>
      </div>
      <div className="alert alert-info">
        승인 매니페스트 기반 발행 준비 데이터(읽기 전용)입니다. 실제 게시·예약 게시는 <b>미연동</b>으로, 어떤 항목도 게시·자동 게시되지 않습니다.
        <div className="row-gap">
          {Q.CHANNEL_ORDER.map((c) => <span key={c}>{Q.PUBLISH_CHANNEL_LABELS[c]} {!Q.CHANNEL_CONNECTED[c] && <NotConnectedBadge />}</span>)}
        </div>
      </div>
      {q.error && <div className="alert alert-error" role="alert">발행 준비 목록을 불러오지 못했습니다: {q.error.message}</div>}
      <Panel
        title="발행 준비 목록"
        subtitle={`${scope} · 준비 ${n.ready} · 확인 불가 ${n.unverified} · 승인 철회 ${n.withdrawn} · 취소 ${n.cancelled}`}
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
        {all?.length === 0 && <EmptyState title="발행 준비 데이터가 없습니다" />}
        {!!all?.length && !items.length && <EmptyState title={`조건에 맞는 항목이 없습니다 (${scope})`} />}
        {items.length > 0 && (
          <div className="table-scroll">
            <table className="data-table">
              <thead><tr><th>콘텐츠</th><th>채널</th><th>계정 표시명</th><th>예정(계획)</th><th>상태</th><th>작성</th></tr></thead>
              <tbody>
                {items.map((i) => (
                  <tr key={i.id}>
                    <td><Link to={`/content-studio/${i.content_id}`}>{i.content?.title ?? '(제목 확인 실패)'}</Link>{i.branch && <div className="muted small">{i.branch}</div>}</td>
                    <td>{Q.PUBLISH_CHANNEL_LABELS[i.channel] ?? i.channel}</td>
                    <td>{i.account_ref?.trim() || '계정 미지정'}</td>
                    <td>{i.scheduled_at ? fmtDateTime(i.scheduled_at) : <span className="muted">미정</span>}</td>
                    <td><Badge tone={Q.QUEUE_STATE_TONES[i.state]}>{Q.QUEUE_STATE_LABELS[i.state]}</Badge></td>
                    <td className="muted small">{fmtDateTime(i.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {q.data?.hasMore && (
          <button className="btn" onClick={() => setLimit(limit + Q.PAGE_SIZE)} disabled={q.loading}>이전 {Q.PAGE_SIZE}건 더 불러오기</button>
        )}
      </Panel>
    </div>
  );
}
