import type { StudioAsset } from '../../lib/studio/types';
import { INGEST_FIXTURE } from '../../services/studioIngestService';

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

/** /api/studio-asset-ingest 가 넣는 고정 합성 PNG. 조회 응답에 SHA-256 이 없어 형식·크기로 구분한다 */
export const isTestImage = (a: StudioAsset) =>
  !a.is_mock && a.mime_type === INGEST_FIXTURE.mime && a.file_size === INGEST_FIXTURE.bytes
  && a.width === INGEST_FIXTURE.width && a.height === INGEST_FIXTURE.height;
