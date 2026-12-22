/** 공식 시험 의뢰 전용 합성 PNG 적재: 고정 fixture 1건, 서버 응답·재조회 판정 */
import type { StudioAsset } from './types';

export const INGEST_FIXTURE = Object.freeze({
  id: 'w2-synthetic-gray-8x8',
  sha256: 'da8c6a6c73ec7901ba90ec48adf2bf1ea6a8e2f9bd0751620240df2b41749ae9',
});
const OPEN_STAGES = ['brief', 'plan', 'copy_concept', 'production', 'review', 'revision'];

/** 버튼 조건: 서버 표식이 정확히 true + 서버가 적재를 허용하는 단계(제목 접두어는 표식 아님) */
export const canIngestTest = (marker: unknown, stage: string) => marker === true && OPEN_STAGES.includes(stage);

const ERROR_KO: Record<string, string> = {
  FORBIDDEN: '권한이 없습니다(편집자 이상).',
  NOT_TEST_CONTENT: '공식 시험 의뢰가 아닙니다.',
  CONTENT_CLOSED: '종료된 의뢰에는 적재할 수 없습니다.',
};

/** 서버 오류 문구. 코드 형식이 아닌 값은 화면에 그대로 옮기지 않는다 */
export function ingestErrorMessage(status: number, body: unknown): string {
  const e = (body as { error?: unknown } | null)?.error;
  const code = typeof e === 'string' && /^\w{1,40}$/.test(e) ? e : `HTTP_${status}`;
  return `적재 실패(${code})${Object.hasOwn(ERROR_KO, code) ? `: ${ERROR_KO[code]}` : ''}`;
}

/** 200 응답의 검증 증거가 모두 맞을 때만 asset_id, 아니면 null */
export function verifiedAssetId(contentId: string, body: unknown): string | null {
  const b = (body ?? {}) as Record<string, unknown>, v = (b.verification ?? {}) as Record<string, unknown>;
  return b.ok === true && typeof b.asset_id === 'string' && typeof b.storage_path === 'string' && b.storage_path.startsWith(`${contentId}/`)
    && b.sha256 === INGEST_FIXTURE.sha256 && v.fixture_id === INGEST_FIXTURE.id && v.sha256_source === 'server_verified'
    ? b.asset_id : null;
}

/** 재조회한 의뢰 자산에서 적재 결과 확인(서버 검증·8×8 PNG·모의 아님) */
export const findIngested = (assets: StudioAsset[], assetId: string) =>
  assets.find((a) => a.id === assetId && a.sha256_source === 'server_verified' && !a.is_mock && !!a.storage_path
    && a.mime_type === 'image/png' && a.width === 8 && a.height === 8) ?? null;
