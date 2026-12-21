/**
 * 화면 → POST /api/studio-asset-ingest 합성 PNG 적재 시험(서버 허용 목록 fixture 1건만).
 * 대상 판정·응답 판정은 순수 함수(tests/studio-ingest-ui.test.ts). 비환자 근거는 서버 허용 목록이며 화면은 id·SHA 만 보낸다.
 */
export const INGEST_TEST_FIXTURE = Object.freeze({
  id: 'w2-synthetic-gray-8x8',
  sha256: 'da8c6a6c73ec7901ba90ec48adf2bf1ea6a8e2f9bd0751620240df2b41749ae9',
});
/** 시험 의뢰 표시: 기존 의뢰서 화면에서 제목을 이 접두어로 시작하게 만든 의뢰만 대상 */
export const TEST_TITLE_PREFIX = '[시험]';
const OPEN_STAGES = ['brief', 'plan', 'copy_concept', 'production', 'review', 'revision'];
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 실증 버튼 표시 조건: 제목 접두어 [시험] + 서버가 적재를 허용하는 열린 단계 */
export function isIngestTestTarget(title: string, stage: string): boolean {
  return typeof title === 'string' && title.trimStart().startsWith(TEST_TITLE_PREFIX) && OPEN_STAGES.includes(stage);
}

export interface IngestTestSuccess {
  asset_id: string;
  storage_path: string;
  sha256: string;
  width: number;
  height: number;
  reused: boolean;
}
export type IngestTestOutcome = { ok: true; result: IngestTestSuccess } | { ok: false; message: string };

const ERROR_KO: Record<string, string> = {
  unauthorized: '로그인이 필요합니다.',
  FORBIDDEN: '권한이 없습니다(편집자 이상).',
  NOT_CONFIGURED: '서버 연결 미설정(이 배포에 Supabase 서버 환경변수 없음).',
  FIXTURE_NOT_APPROVED: '서버 허용 목록에 없는 PNG 입니다.',
  CONTENT_NOT_FOUND: '의뢰를 찾을 수 없습니다.',
  CONTENT_CLOSED: '종료된 의뢰에는 적재할 수 없습니다.',
  STAGE_NOT_ALLOWED: '현재 단계에서는 적재할 수 없습니다.',
};

/**
 * 서버 응답 판정. 성공은 200 + ok + 서버 재계산 server_verified + 고정 SHA + 이 의뢰 경로 + 8×8 일 때만.
 * 하나라도 빠지면 실패(실제 결과물 없는 성공 표시 금지).
 */
export function judgeIngestResponse(contentId: string, status: number, body: unknown): IngestTestOutcome {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  if (status !== 200 || b.ok !== true) {
    const code = typeof b.error === 'string' ? b.error : `HTTP_${status}`;
    const stage = typeof b.stage === 'string' ? ` · 단계 ${b.stage}` : '';
    return { ok: false, message: `적재 실패(${code}${stage})${ERROR_KO[code] ? `: ${ERROR_KO[code]}` : ''}` };
  }
  const v = (b.verification && typeof b.verification === 'object' ? b.verification : {}) as Record<string, unknown>;
  const fx = INGEST_TEST_FIXTURE;
  const valid = typeof b.asset_id === 'string' && ID_RE.test(b.asset_id)
    && typeof b.storage_path === 'string' && b.storage_path.startsWith(`${contentId}/`) && b.storage_path.endsWith('.png')
    && b.sha256 === fx.sha256 && v.sha256_source === 'server_verified' && v.server_recomputed === true
    && v.fixture_id === fx.id && v.input_sha256 === fx.sha256 && b.width === 8 && b.height === 8 && typeof b.reused === 'boolean';
  if (!valid) return { ok: false, message: '서버 응답에 검증 증거가 부족해 성공으로 표시하지 않습니다(INCOMPLETE_EVIDENCE).' };
  return { ok: true, result: { asset_id: b.asset_id as string, storage_path: b.storage_path as string, sha256: fx.sha256, width: 8, height: 8, reused: b.reused as boolean } };
}
