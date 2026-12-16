/**
 * A/B 콘셉트의 계정·콘텐츠별 임시 초안. studio_update_plan 은 concept 통째 교체·충돌 검증이 없어 서버에는 쓰지 않는다.
 * 선택값만 저장하고 제목·목적 등이 들어가는 지시문 전문은 저장하지 않는다.
 */
import { clampSeconds, type ConceptId, type OutputKind } from './conceptPresets';

export type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
export interface ConceptDraft { concept: ConceptId; output: OutputKind; seconds?: number; applied_at: string }

/** 서버 studio_update_plan 과 같은 편집 가능 단계. 이후는 반영본 고정 */
export const isDraftEditable = (stage: string, canEdit: boolean) => canEdit && ['brief', 'plan', 'copy_concept'].includes(stage);
export const draftKey = (userId: string, contentId: string) => `w2.studio.conceptDraft.v2:${userId}:${contentId}`;

export function browserDraftStorage(): DraftStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function parseDraft(v: unknown): ConceptDraft | null {
  const x = (v && typeof v === 'object' ? v : {}) as Partial<ConceptDraft>;
  if ((x.concept !== 'A' && x.concept !== 'B') || (x.output !== 'feed' && x.output !== 'shorts') || typeof x.applied_at !== 'string') return null;
  return { concept: x.concept, output: x.output, seconds: x.output === 'shorts' ? clampSeconds(x.seconds) : undefined, applied_at: x.applied_at };
}

export function loadDraft(storage: DraftStorage | null, userId: string | null, contentId: string): ConceptDraft | null {
  if (!storage || !userId) return null;
  try {
    storage.removeItem(`w2.studio.conceptDraft.v1:${contentId}`); // 이전 형식(계정 구분 없음·전문 포함) 삭제
    const raw = storage.getItem(draftKey(userId, contentId));
    return raw ? parseDraft(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

export type DraftError = 'locked' | 'storage_unavailable' | 'unconfirmed';

/** 권한 없음·제작 단계 이후·식별정보 확인 전이면 거부(기존 반영본 유지). 선택값 외 필드는 버린다 */
export function saveDraft(
  storage: DraftStorage | null, userId: string | null, contentId: string, o: { editable: boolean; confirmed: boolean }, draft: ConceptDraft,
): { ok: true; draft: ConceptDraft } | { ok: false; reason: DraftError } {
  if (!o.editable) return { ok: false, reason: 'locked' };
  if (!o.confirmed) return { ok: false, reason: 'unconfirmed' };
  const clean = parseDraft(draft);
  try {
    if (!storage || !userId || !clean) throw new Error();
    storage.setItem(draftKey(userId, contentId), JSON.stringify(clean));
    return { ok: true, draft: clean };
  } catch {
    return { ok: false, reason: 'storage_unavailable' };
  }
}

export const DRAFT_ERRORS: Record<DraftError, string> = {
  locked: '제작 단계 이후에는 반영본이 고정되어 바꿀 수 없습니다(복사만 가능).',
  storage_unavailable: '이 브라우저에 임시 초안을 저장할 수 없습니다. 지시문을 복사해 사용하십시오.',
  unconfirmed: '먼저 제목·목적·핵심 메시지·대상에 환자 이름·연락처 등 식별정보가 없는지 확인하십시오.',
};
