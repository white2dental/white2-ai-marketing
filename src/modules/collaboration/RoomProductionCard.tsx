import { Link } from 'react-router-dom';
import { Badge } from '../../components/ui/Badge';
import type { RoomProduction } from '../../services/roomService';
import type { Campaign } from '../../services/studioService';
import { campaignSteps, campaignView } from '../studio/campaignLogic';

export type Production = RoomProduction & { campaign: Campaign | null };

/** 회의 결론 아래: 이어진 제작의 진행 상황, 또는 제작 시작 버튼 */
export function RoomProductionCard({ made, latest, canStart, busy, onStart }: { made: Production | null; latest: boolean; canStart: boolean; busy: boolean; onStart: () => void }) {
  if (made?.status === 'started') {
    const c = made.campaign;
    const v = c && campaignView(c);
    return (
      <div className="room-made" data-testid="room-production">
        <div className="row-gap">
          <b>{c?.title ?? '카드뉴스와 게시글 제작'}</b>
          {v && <Badge tone={v.tone}>{v.label}</Badge>}
          <Link className="btn" to={c ? `/content-studio/${c.content_id}` : '/content-studio'}>결과 보기</Link>
        </div>
        {c && v?.open && !v.needsAnswer && <div className="muted small">{campaignSteps(c).join(' · ')}</div>}
        {c && v?.needsAnswer && (
          <p className="small error-cell pre-wrap">{c.status === 'blocked' ? c.blocked_reason : 'AI 제작과 검수가 끝나 관리자 승인을 기다립니다.'} <Link to="/content-studio">답변하기</Link></p>
        )}
      </div>
    );
  }
  if (!canStart || (!latest && made?.status !== 'failed')) return null;
  return (
    <div className="room-made" data-testid="room-production">
      {made?.status === 'failed' && <p className="small error-cell">제작을 시작하지 못했습니다. {made.error}</p>}
      <div className="row-gap">
        <button className="btn btn-primary" disabled={busy} onClick={onStart}>OK, 바로 제작</button>
        <span className="muted small">누르거나 "오케이"라고 답하면 카드뉴스와 게시글을 만들고 AI끼리 검수합니다. 비용이 발생하며, 실제 업로드는 하지 않습니다.</span>
      </div>
    </div>
  );
}
