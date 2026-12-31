import { Link } from 'react-router-dom';
import { Badge } from '../../components/ui/Badge';
import { campaignSteps, campaignView } from '../studio/campaignLogic';
import { canConfirm, type Production } from './roomDraftState';
import { RoomDraft } from './RoomDraft';

interface Props { made: Production | null; latest: boolean; canStart: boolean; canApprove: boolean; busy: boolean; onStart: () => void; onConfirm: (p: Production) => void; onPrepare: (p: Production) => void; onShown?: () => void }

/** 회의 결론 아래: 이어진 제작의 진행 상황과 초안, 또는 제작 시작 버튼 */
export function RoomProductionCard({ made, latest, canStart, canApprove, busy, onStart, onConfirm, onPrepare, onShown }: Props) {
  if (made?.status === 'started') {
    const c = made.campaign;
    const v = c && campaignView(c);
    const label = made.edits.length ? `수정본 ${made.edits.length}` : '초안';
    return (
      <div className="room-made" data-testid="room-production">
        <div className="row-gap">
          <b>{c?.title ?? '카드뉴스와 게시글 제작'}</b>
          {c?.status === 'ready' && c.stage === 'approved' ? <Badge tone={made.confirmed_at ? 'good' : 'warning'}>{made.confirmed_at ? '확정 (업로드 미연동)' : `${label} · 확인해 주세요`}</Badge>
            : v && <Badge tone={v.tone}>{v.label}</Badge>}
          <Link className="btn" to={c ? `/content-studio/${c.content_id}` : '/content-studio'}>결과 보기</Link>
        </div>
        {made.edits.length > 0 && (
          <ul className="room-edits small" aria-label="수정 요청">{made.edits.map((e, i) => <li key={i}><b>수정 요청 {i + 1}</b> {e.text}</li>)}</ul>
        )}
        {c && v?.open && !v.needsAnswer && <div className="muted small">{campaignSteps(c).join(' · ')}</div>}
        {c && v?.needsAnswer && <p className="small error-cell pre-wrap">{c.status === 'blocked' ? c.blocked_reason : 'AI 제작과 검수가 끝나 관리자 승인을 기다립니다.'} {latest && canStart ? '아래 입력칸에 답하거나 고칠 점을 적으면 다시 만듭니다.' : <Link to="/content-studio">답변하기</Link>}</p>}
        {c && (c.status === 'ready' || v?.needsAnswer) && <RoomDraft campaign={c} label={label} onShown={latest ? onShown : undefined} />}
        {c && made.confirmed_at && canApprove && <div className="row-gap"><button className="btn" disabled={busy} onClick={() => onPrepare(made)}>업로드 준비 열기</button></div>}
        {canConfirm(made) && (
          <div className="row-gap">
            {canApprove && <button className="btn btn-primary" disabled={busy} onClick={() => onConfirm(made)}>이대로 확정</button>}
            {latest && canStart && <span className="muted small">고칠 점이 있으면 아래 입력칸에 적어 주세요. 다시 만들 때마다 비용이 발생하며, 실제 업로드는 하지 않습니다.</span>}
          </div>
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
        <span className="muted small">누르거나 "오케이"라고 답하면 카드뉴스와 게시글을 만들고 AI끼리 검수한 뒤 초안을 여기에 올립니다. 비용이 발생하며, 실제 업로드는 하지 않습니다.</span>
      </div>
    </div>
  );
}
