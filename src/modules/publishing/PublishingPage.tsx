import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Badge } from '../../components/ui/Badge';
import { EmptyState } from '../../components/ui/EmptyState';
import { Panel } from '../../components/ui/Panel';
import { fmtDateTime } from '../../lib/format';
import * as Q from '../../lib/publishing/queue';
import { listPublishQueue } from '../../services/publishingService';
import { useAsyncData } from '../collaboration/useAsyncData';

const load = () => listPublishQueue();
const opts = (o: Record<string, string>, all: string) =>
  [['', all], ...Object.entries(o)].map(([v, l]) => <option key={v} value={v}>{l}</option>);

export function PublishingPage() {
  const q = useAsyncData(load);
  const [ch, setCh] = useState('');
  const [st, setSt] = useState('');
  const all = q.data?.items;
  const items = useMemo(() => Q.filterQueue(all ?? [], ch, st), [all, ch, st]);
  const scope = q.data ? Q.scopeNote(q.data.items.length, q.data.older) : '';
  return (
    <div className="page">
      <div className="page-head"><h1>SNS 발행 관리</h1><button className="btn" onClick={q.reload} disabled={q.loading}>새로고침</button></div>
      <div className="alert alert-info">
        승인 매니페스트 기반 발행 준비 데이터(읽기 전용)입니다. 모든 채널의 실제 게시·예약 게시는 <b>미연동</b>이며 어떤 항목도 게시되지 않습니다.
      </div>
      {q.error && <div className="alert alert-error" role="alert">발행 준비 목록을 불러오지 못했습니다: {q.error.message}</div>}
      <Panel
        title="발행 준비 목록"
        subtitle={scope}
        actions={<div className="row-gap">
          <select aria-label="채널 필터" value={ch} onChange={(e) => setCh(e.target.value)}>{opts(Q.CHANNEL_LABELS, '채널 전체')}</select>
          <select aria-label="상태 필터" value={st} onChange={(e) => setSt(e.target.value)}>{opts(Q.STATE_LABELS, '상태 전체')}</select>
        </div>}
      >
        {q.loading && !q.data && <div className="loading">불러오는 중…</div>}
        {all && !items.length && <EmptyState title={`${all.length ? '조건에 맞는 항목이' : '발행 준비 데이터가'} 없습니다 (${scope})`} />}
        {items.length > 0 && <div className="table-scroll"><table className="data-table">
          <thead><tr><th>콘텐츠</th><th>채널</th><th>계정 표시명</th><th>예정(계획)</th><th>상태</th></tr></thead>
          <tbody>{items.map((i) => <tr key={i.id}>
            <td><Link to={`/content-studio/${i.content_id}`}>{i.title ?? '(제목 확인 실패)'}</Link></td>
            <td>{Q.CHANNEL_LABELS[i.channel] ?? i.channel}</td>
            <td>{i.account_ref?.trim() || '계정 미지정'}</td>
            <td>{i.scheduled_at ? fmtDateTime(i.scheduled_at) : '미정'}</td>
            <td><Badge tone={Q.STATE_TONES[i.state]}>{Q.STATE_LABELS[i.state]}</Badge></td>
          </tr>)}</tbody>
        </table></div>}
      </Panel>
    </div>
  );
}
