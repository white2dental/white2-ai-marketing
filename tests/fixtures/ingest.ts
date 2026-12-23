/** 합성 PNG 적재 시험 공통 값(가상 값만) */
import { INGEST_FIXTURE as FX } from '../../src/services/studioIngestService';

export const PATH = 'c-1/a.png', TOKEN = 'user-test-jwt';
/** /api/studio-asset-ingest 성공 응답 */
export const good = (source = 'server_verified') => ({
  ok: true, asset_id: 'A', storage_path: PATH, sha256: FX.sha256, verification: { fixture_id: FX.id, sha256_source: source },
});
/** studio_get 재조회 응답 */
export const studio = (assets: unknown[] = [{
  id: 'A', storage_path: PATH, sha256_source: 'server_verified', is_mock: false, mime_type: 'image/png', file_size: 268, width: 8, height: 8,
}]) => ({ content: { id: 'c-1' }, versions: [], reviews: [], assets, brief: { stage: 'review', formats: [{}] } });
