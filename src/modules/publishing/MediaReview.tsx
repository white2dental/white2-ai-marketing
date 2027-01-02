import { useCallback, useEffect, useState } from 'react';
import { Badge } from '../../components/ui/Badge';
import { fmtDateTime } from '../../lib/format';
import { getMediaReview, startMediaReview, type MediaReview as Review } from '../../services/mediaReviewService';
import { useAsyncData } from '../collaboration/useAsyncData';
import { CHECK_NAME, reviewError, reviewState, where } from './reviewView';

/** 다른 AI 가 실제 파일을 보고 들은 검수 결과. version 이 바뀌면(글·파일 수정) 다시 읽는다 */
export function MediaReview({ postId, kind, version, confirmed, canEdit, onReview }: { postId: string; kind: 'image' | 'video'; version: string; confirmed: boolean; canEdit: boolean; onReview: (r: Review | null) => void }) {
  // version 은 다시 읽는 계기로만 쓴다
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const { data: r, error, loading, reload } = useAsyncData(useCallback(() => getMediaReview(postId), [postId, version]));
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const waiting = !!r && (r.status === 'queued' || r.status === 'running') && !r.stalled;
  useEffect(() => {
    if (!waiting || loading) return;
    const t = setTimeout(reload, 5000);
    return () => clearTimeout(t);
  }, [waiting, loading, reload]);
  useEffect(() => onReview(r), [r, onReview]);
  if (error?.kind === 'schema_missing') return null; // DB 적용 전
  const start = async () => {
    setBusy(true);
    setFailed(null);
    await startMediaReview(postId).catch((e: unknown) => setFailed(e instanceof Error ? e.message : String(e)));
    setBusy(false);
    reload();
  };
  const s = reviewState(r), done = r?.status === 'done' ? r : null;
  const can = confirmed && canEdit && !waiting && !loading && !done?.current;
  const problems = done?.checks?.filter((c) => c.result === 'problem') ?? [];
  return (
    <div className="post-review" aria-label="실제 파일 검수">
      <div className="row-gap">
        <b>실제 파일 검수</b> <Badge tone={s.tone}>{s.label}</Badge>
        {done && <span className="small muted">{done.reviewer} · {fmtDateTime(done.at)}</span>}
        {can && <button className="btn btn-sm" disabled={busy} onClick={() => void start()}>{busy ? '시작하는 중…' : r ? '다시 검수하기' : '검수하기'}</button>}
        {can && <span className="small muted">글과 파일이 구글 Gemini로 전송되고 비용이 듭니다.</span>}
        {!confirmed && !done?.current && <span className="small muted">환자 사진·정보가 없음을 확인하고 확정하면 검수할 수 있습니다.</span>}
      </div>
      {r?.status === 'failed' && <p className="small muted">{reviewError(r.error)}</p>}
      {(failed || error) && <p className="small error-cell" role="alert">{failed ?? error?.message}</p>}
      {problems.length > 0 && <ul className="small">{problems.map((c) => <li key={c.key}><b>{CHECK_NAME[c.key] ?? c.key}</b>{where(kind, c.at)}: {c.note}</li>)}</ul>}
      {done?.evidence && (
        <details>
          <summary>AI가 실제로 보고 들은 것</summary>
          <ul className="small">{done.evidence.scenes.map((x, i) => <li key={i}><b>{where(kind, x.at).trim()}{x.to != null && `~${where(kind, x.to).trim()}`}</b> {x.seen}</li>)}</ul>
          {done.evidence.heard && <p className="small"><b>소리</b> {done.evidence.heard}</p>}
          {kind === 'video' && <p className="small muted">AI는 영상을 1초에 한 장면꼴로 봅니다. 아주 짧게 지나가는 장면이나 미세한 음질 문제는 놓칠 수 있습니다.</p>}
          <p className="small muted">음악·사진·글꼴의 사용 권리는 파일을 봐서 알 수 없어 검수하지 않았습니다. 직접 확인해 주세요.</p>
        </details>
      )}
    </div>
  );
}
