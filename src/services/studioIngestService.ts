import { requireSupabase } from '../lib/supabase';
import { DataError, toDataError } from './errors';
import { getStudio } from './studioService';

/**
 * 공식 시험 의뢰에 고정 합성(비환자) PNG 1개를 적재하고 재조회로 확인한다. 화면은 IngestTestPanel.
 * 화면 계약:
 * - studioIsTest(contentId): 서버 표식이 정확히 true 일 때만 true. 버튼 표시용이며 실제 차단은 서버(/api/studio-asset-ingest)가 한다.
 * - ingestTestPng(contentId): 서버 검증 증거와 재조회 자산이 모두 일치하면 storage_path, 아니면 DataError(message 는 화면 표시 가능).
 *   호출마다 세션을 먼저 확인하고, 같은 세션(액세스 토큰)·같은 의뢰의 진행 중 호출만 요청 1건을 공유한다. 끝나면 다시 호출할 수 있다.
 *   진행 중 로그아웃·계정 전환·토큰 갱신이 있으면 결과를 버리고 kind 'conflict' 로 실패한다(서버 적재는 멱등이라 재시도 안전).
 * - 화면 이탈 뒤 늦은 결과 폐기, 역할·단계별 버튼 표시, 미리보기는 화면 몫이다.
 */
export const INGEST_FIXTURE = {
  id: 'w2-synthetic-gray-8x8',
  sha256: 'da8c6a6c73ec7901ba90ec48adf2bf1ea6a8e2f9bd0751620240df2b41749ae9',
  mime: 'image/png', width: 8, height: 8, bytes: 268,
} as const;

export async function studioIsTest(contentId: string): Promise<boolean> {
  const { data, error } = await requireSupabase().rpc('studio_is_test', { p_content_id: contentId });
  if (error) throw toDataError(error);
  return data === true;
}

// 화면에 표시할 수 있는 서버 오류 코드(ingestHandler·assetIngest·assetVerify). 그 밖은 HTTP 상태만 표시
const KNOWN_ERRORS: readonly unknown[] = ('unauthorized NOT_CONFIGURED TOO_LARGE INVALID_JSON INVALID_INPUT FIXTURE_NOT_APPROVED SHA256_MISMATCH FORBIDDEN '
  + 'TARGET_UNREACHABLE TARGET_CHECK_FAILED NOT_TEST_CONTENT ROLE_NOT_ALLOWED AUTH_UNREACHABLE LOOKUP_FAILED CONTENT_NOT_FOUND '
  + 'STAGE_ROW_INVALID CONTENT_CLOSED STAGE_NOT_ALLOWED STORAGE_UNREACHABLE REGISTER_UNREACHABLE REGISTER_BAD_RESPONSE '
  + 'REGISTER_RACE_LOOKUP_FAILED PATH_SHA_CONFLICT SERVER_MISMATCH VERIFY_FAILED ASSET_NOT_FOUND NO_FINGERPRINT SIZE_INVALID '
  + 'OBJECT_MISSING ETAG_UNAVAILABLE OBJECT_CHANGED SIZE_MISMATCH RECORD_FAILED').split(' ');

const currentToken = async () => (await requireSupabase().auth.getSession()).data.session?.access_token;

async function requestIngest(contentId: string, token: string): Promise<string> {
  const assertSameSession = async () => {
    if (await currentToken() !== token) throw new DataError('conflict', '로그인 세션이 바뀌어 결과를 폐기했습니다. 다시 시도하십시오.');
  };
  const res = await fetch('/api/studio-asset-ingest', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ content_id: contentId, fixture_id: INGEST_FIXTURE.id, sha256: INGEST_FIXTURE.sha256 }),
    signal: AbortSignal.timeout(60_000),
  }).catch(() => { throw new DataError('network', '적재 응답 없음'); });
  const b = (await res.json().catch(() => null) ?? {}) as { [k: string]: unknown; verification?: Record<string, unknown> };
  await assertSameSession();
  if (res.status !== 200) throw new DataError('invalid', `적재 실패(${KNOWN_ERRORS.includes(b.error) ? String(b.error) : res.status})`);
  const { asset_id: id, storage_path: path, verification: v } = b;
  if (b.ok !== true || typeof id !== 'string' || typeof path !== 'string' || !path.startsWith(`${contentId}/`)
    || b.sha256 !== INGEST_FIXTURE.sha256 || v?.fixture_id !== INGEST_FIXTURE.id || v.sha256_source !== 'server_verified') {
    throw new DataError('invalid', '서버 검증 증거 부족');
  }
  const { assets } = await getStudio(contentId);
  await assertSameSession();
  const found = assets.some((a) => a.id === id && a.storage_path === path && a.sha256_source === 'server_verified'
    && a.is_mock === false && a.mime_type === INGEST_FIXTURE.mime && a.file_size === INGEST_FIXTURE.bytes
    && a.width === INGEST_FIXTURE.width && a.height === INGEST_FIXTURE.height);
  if (!found) throw new DataError('invalid', '재조회 결과 불일치');
  return path;
}

const ingesting = new Map<string, Promise<string>>();
/** 세션·의뢰별 진행 중 요청은 1건 */
export async function ingestTestPng(contentId: string): Promise<string> {
  const token = await currentToken();
  if (!token) throw new DataError('forbidden', '로그인이 필요합니다.');
  const key = JSON.stringify([token, contentId]);
  const p = ingesting.get(key) ?? requestIngest(contentId, token).finally(() => ingesting.delete(key));
  ingesting.set(key, p);
  return p;
}
