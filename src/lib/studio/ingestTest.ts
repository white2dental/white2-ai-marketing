/**
 * 화면 → POST /api/studio-asset-ingest 합성 PNG 적재 시험(서버 허용 목록 fixture 1건만).
 * 대상 = 공식 시험 의뢰(서버 표식). 비환자 근거는 서버 허용 목록이며 화면은 id·SHA 만 보낸다. 시험: tests/studio-ingest-ui.test.ts
 */
export const INGEST_TEST_FIXTURE = Object.freeze({
  id: 'w2-synthetic-gray-8x8',
  sha256: 'da8c6a6c73ec7901ba90ec48adf2bf1ea6a8e2f9bd0751620240df2b41749ae9',
});
const OPEN_STAGES = ['brief', 'plan', 'copy_concept', 'production', 'review', 'revision'];
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** 표식 없음 안내: 제목 접두어가 아닌 공식 생성 경로의 표식(연결 작업 is_test)만 인정 */
export const NOT_TEST_MESSAGE = '공식 시험 의뢰가 아닙니다(연결 작업 TEST 표식 없음). 목록 → "새 제작 의뢰"에서 "시험 의뢰" 체크 후 등록한 의뢰에서만 가능합니다.';

/** 버튼 표시 조건: 서버 표식(studio_is_test === true) + 서버가 적재를 허용하는 열린 단계 */
export function isIngestTestTarget(marker: unknown, stage: string): boolean {
  return marker === true && OPEN_STAGES.includes(stage);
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
  NOT_TEST_CONTENT: NOT_TEST_MESSAGE,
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

export interface IngestDeps {
  isTest: (contentId: string) => Promise<boolean>;
  token: () => Promise<string | null>;
  fetchFn: typeof fetch;
}

/** 표식 재확인 → 고정 fixture 1건 요청 → 응답 판정. 표식이 없으면 요청하지 않는다 */
export async function requestIngestTest(contentId: string, d: IngestDeps): Promise<IngestTestOutcome> {
  if ((await d.isTest(contentId).catch(() => false)) !== true) return { ok: false, message: NOT_TEST_MESSAGE };
  const token = await d.token();
  if (!token) return { ok: false, message: '로그인이 필요합니다.' };
  let res: Response;
  try {
    res = await d.fetchFn('/api/studio-asset-ingest', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ content_id: contentId, fixture_id: INGEST_TEST_FIXTURE.id, sha256: INGEST_TEST_FIXTURE.sha256 }),
    });
  } catch {
    return { ok: false, message: '적재 함수에 연결할 수 없습니다(미배포 환경일 수 있음).' };
  }
  return judgeIngestResponse(contentId, res.status, await res.json().catch(() => null));
}

/** 연속 클릭 시 진행 중 요청 1건만(같은 Promise 반환). 실제 요청이 성공하면 그 요청의 onSuccess(자산 목록 새로고침) 1회 */
export function ingestRunner(run: () => Promise<IngestTestOutcome>): (onSuccess: () => void) => Promise<IngestTestOutcome> {
  let pending: Promise<IngestTestOutcome> | null = null;
  return (onSuccess) => pending ??= run()
    .catch((): IngestTestOutcome => ({ ok: false, message: '적재 시험을 시작할 수 없습니다(Supabase 연결 확인).' }))
    .then((r) => { if (r.ok) onSuccess(); return r; })
    .finally(() => { pending = null; });
}

/** 성공 결과 ↔ 새로고침된 자산 목록·비공개 미리보기 URL 연결 */
export function ingestPreview(r: IngestTestSuccess, assets: { id: string; sha256_source?: string | null }[], url: (id: string) => string | null) {
  const listed = assets.find((a) => a.id === r.asset_id);
  return { listed: !!listed, verified: listed?.sha256_source === 'server_verified', url: listed ? url(r.asset_id) : null };
}
