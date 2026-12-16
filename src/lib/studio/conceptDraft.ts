/**
 * A/B 콘셉트의 콘텐츠별 임시 초안. studio_update_plan 은 concept 통째 교체·충돌 검증이 없어
 * 서버에는 쓰지 않고 이 브라우저 저장소에만 둔다(기기·사용자 간 비공유, 지워질 수 있음).
 */
import { parseSavedPreset, type SavedPreset } from './conceptPresets';

export interface DraftStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** 서버 studio_update_plan 과 같은 편집 가능 단계. 이후는 반영본 고정 */
export const DRAFT_EDITABLE_STAGES = ['brief', 'plan', 'copy_concept'] as const;
export const isDraftEditable = (stage: string, canEdit: boolean) =>
  canEdit && (DRAFT_EDITABLE_STAGES as readonly string[]).includes(stage);

export const draftKey = (contentId: string) => `w2.studio.conceptDraft.v1:${contentId}`;

export function browserDraftStorage(): DraftStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function loadDraft(storage: DraftStorage | null, contentId: string): SavedPreset | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(draftKey(contentId));
    return raw ? parseSavedPreset(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

export type DraftResult = { ok: true; draft: SavedPreset } | { ok: false; reason: 'locked' | 'storage_unavailable' };

/** 제작 단계 이후·권한 없음이면 거부(기존 반영본 유지) */
export function saveDraft(storage: DraftStorage | null, contentId: string, editable: boolean, preset: SavedPreset): DraftResult {
  if (!editable) return { ok: false, reason: 'locked' };
  if (!storage) return { ok: false, reason: 'storage_unavailable' };
  try {
    storage.setItem(draftKey(contentId), JSON.stringify(preset));
    return { ok: true, draft: preset };
  } catch {
    return { ok: false, reason: 'storage_unavailable' };
  }
}

export const DRAFT_ERRORS: Record<'locked' | 'storage_unavailable', string> = {
  locked: '제작 단계 이후에는 반영본이 고정되어 바꿀 수 없습니다(복사만 가능).',
  storage_unavailable: '이 브라우저에 임시 초안을 저장할 수 없습니다. 지시문을 복사해 사용하십시오.',
};
