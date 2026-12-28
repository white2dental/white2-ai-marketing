import { useState } from 'react';
import { Badge } from '../../components/ui/Badge';
import { Panel } from '../../components/ui/Panel';
import { fmtDateTime } from '../../lib/format';
import { fetchYouTubeStats, type YouTubeStats } from '../../services/youtubeStatsService';

const n = (v: number | null) => (v === null ? '비공개·미제공' : v.toLocaleString('ko-KR'));

/** 공식 채널의 공개 통계. 누를 때마다 YouTube 에서 바로 읽고 저장하지 않는다(추이 없음). */
export function YouTubeStatsPanel() {
  const [stats, setStats] = useState<YouTubeStats | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function load() {
    setBusy(true);
    setError(null);
    setStats(null);
    try {
      setStats(await fetchYouTubeStats());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const c = stats?.channel;
  return (
    <Panel title="YouTube 채널 통계" subtitle="공식 채널(@white_e)의 공개 숫자만 읽습니다. 시청 시간·유입 경로·영상 업로드는 미연동입니다."
      actions={<>{stats && <Badge tone="good">읽기 확인됨</Badge>} <button className="btn btn-sm" disabled={busy} onClick={() => void load()}>{busy ? '불러오는 중…' : '통계 불러오기'}</button></>}>
      {error && <div className="alert alert-error" role="alert">{error}</div>}
      {!stats && !error && <p className="muted small">통계 불러오기를 누르면 YouTube 에서 지금 숫자를 가져옵니다. 저장하지 않습니다.</p>}
      {c && (
        <>
          <p>{c.title} · 구독자 <b>{n(c.subscribers)}</b> · 전체 조회수 <b>{n(c.views)}</b> · 공개 영상 <b>{n(c.videos)}</b></p>
          <p className="muted small">{fmtDateTime(stats.fetched_at)} 기준. YouTube 가 구독자 수를 앞 세 자리까지만 내려서 알려줍니다.</p>
          {stats.recent.length === 0 ? <p className="small">표시할 공개 영상이 없습니다.</p> : (
            <div className="table-scroll">
              <table className="data-table">
                <thead><tr><th>최근 영상</th><th>게시</th><th className="num">조회수</th><th className="num">좋아요</th><th className="num">댓글</th></tr></thead>
                <tbody>
                  {stats.recent.map((v) => (
                    <tr key={v.id}>
                      <td><a href={`https://www.youtube.com/watch?v=${v.id}`} target="_blank" rel="noreferrer">{v.title}</a></td>
                      <td>{fmtDateTime(v.published_at)}</td><td className="num">{n(v.views)}</td><td className="num">{n(v.likes)}</td><td className="num">{n(v.comments)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </Panel>
  );
}
