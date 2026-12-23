import type { Campaign } from '../../services/studioService';

const TASK: Record<string, string> = {
  queued: '대기', assigned: '대기', in_progress: '작성 중', review: '상대 AI 검수 중', awaiting_approval: '승인 대기', on_hold: '멈춤', done: '완료', failed: '실패', cancelled: '취소',
};
const LABEL: Record<Campaign['status'], [string, 'neutral' | 'info' | 'good' | 'warning' | 'serious']> = {
  producing: ['제작 중', 'info'],
  checking: ['최종 점검 중', 'info'],
  awaiting_owner: ['관리자 승인 대기', 'warning'],
  ready: ['게시 준비 완료 (업로드 미연동)', 'good'],
  blocked: ['확인 필요', 'serious'],
  cancelled: ['중단됨', 'neutral'],
};

/** 멈춘 뒤 관리자가 제작 화면에서 직접 승인·반려한 건은 그 결과를 따른다 */
export function campaignView(c: Pick<Campaign, 'status' | 'stage'>) {
  const waiting = c.status === 'blocked' || c.status === 'awaiting_owner';
  const manual = waiting && ({ approved: '승인됨', rejected: '반려됨', cancelled: '취소됨', withdrawn: '승인 철회됨' } as Record<string, string>)[c.stage];
  const [label, tone] = manual ? ([manual, 'neutral'] as const) : LABEL[c.status];
  return { label, tone, needsAnswer: c.status === 'blocked' && !manual, open: !manual && c.status !== 'ready' && c.status !== 'cancelled' };
}

export function campaignSteps(c: Pick<Campaign, 'tasks'>): string[] {
  const s = (k: 'cards' | 'caption' | 'check') => TASK[c.tasks?.[k]?.status ?? ''] ?? '시작 전';
  return [`카드 문구(GPT): ${s('cards')}`, `게시글(Claude): ${s('caption')}`, `최종 점검: ${s('check')}`];
}
