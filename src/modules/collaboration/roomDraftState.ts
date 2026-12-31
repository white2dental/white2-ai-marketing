import type { RoomProduction } from '../../services/roomService';
import type { Campaign } from '../../services/studioService';
import { campaignView } from '../studio/campaignLogic';

export type Production = RoomProduction & { campaign: Campaign | null };

/** 지금 고칠 수 있는 초안인지(만드는 중이거나 제작 화면에서 직접 마무리한 건은 아니다) */
export const canRevise = (p: Production | null | undefined) => {
  const c = p?.status === 'started' ? p.campaign : null;
  return !!c && ((c.status === 'ready' && ['approved', 'withdrawn'].includes(c.stage)) || campaignView(c).needsAnswer);
};
/** 확정만 남은 초안 */
export const canConfirm = (p: Production | null | undefined) => p?.status === 'started' && !p.confirmed_at && p.campaign?.status === 'ready' && p.campaign.stage === 'approved';
