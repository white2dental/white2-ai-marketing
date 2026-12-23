import type { StudioAsset } from '../../lib/studio/types';
import type { AssetUrls } from './useAssetUrls';

export type ImageSlot = 'background' | 'photo';
export const SLOT_LABELS: Record<ImageSlot, string> = { background: '배경', photo: '사진 칸' };
const SLOT_ROLES: Record<ImageSlot, readonly string[]> = {
  background: ['ai_background', 'facility_photo', 'other'],
  photo: ['doctor_photo', 'clinical_photo', 'facility_photo', 'final_artwork'],
};

export const slotsOf = (a: StudioAsset): ImageSlot[] =>
  (Object.keys(SLOT_ROLES) as ImageSlot[]).filter((s) => SLOT_ROLES[s].includes(a.asset_role ?? ''));

/** 디자인에 새로 넣을 수 없는 이유(없으면 null). 승인 게이트의 자산 조건을 미리 알리는 것이며 최종 판정은 서버가 한다 */
export function blockedReason(a: StudioAsset): string | null {
  if (a.sensitivity !== 'none' && !a.consent_ref) return '동의 근거 없음';
  if (a.is_mock) return null; // 모의 배경은 배치 확인용으로만 허용(기존 검사·승인 게이트가 차단)
  if (!a.storage_path) return '저장 파일 없음';
  if (a.sha256_source === 'mismatch') return '서버 검증 불일치';
  if (a.sha256_source !== 'server_verified') return '서버 검증 전';
  return null;
}

/** 지금 디자인에 새로 넣을 수 없는 이유. 이미지 선택과 드롭다운이 함께 쓴다 */
export function placeReason(a: StudioAsset, urls: Pick<AssetUrls, 'load'>): string | null {
  const why = blockedReason(a);
  if (why || a.is_mock) return why;
  const load = urls.load(a.id);
  return load === 'ready' ? null : load === 'failed' ? '불러오기 실패' : '불러오는 중';
}

/**
 * /api/studio-asset-ingest 로 들어온 고정 합성 PNG.
 * 그 경로만 `<content_id>/<해시 36자, 하이픈 없음>.png` 로 저장하므로(assetIngest.ts ingestPath) 저장 경로를 출처로 본다.
 * 일반 업로드는 하이픈이 있는 UUID 라서 크기·치수가 같아도 시험으로 표시하지 않는다.
 */
export const isTestImage = (a: StudioAsset) => !a.is_mock && /\/[0-9a-f]{36}\.png$/.test(a.storage_path ?? '');
