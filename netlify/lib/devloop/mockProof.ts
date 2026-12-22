/**
 * [오프라인 실증 · 어디에도 연결하지 않음] 서명된 실행 신원(OIDC 형식 JWS) 검증 helper.
 * 발급자·대상이 가상 값이라 실제 GitHub 토큰은 항상 거부된다. 네트워크·로그·토큰 값 노출 없음.
 *
 * 성공은 "고정 키가 서명했고 기대한 저장소·PR·실행·job 신원과 같다" 까지만 뜻한다(approval 은 항상 not_evaluated).
 * 승인 근거로 쓰려면 아래를 서명과 별개인 신뢰 근거(서버 직접 조회)로 모두 확인해야 한다.
 *  1. 워크플로: PR 이 바꿀 수 있으므로 workflow_sha 커밋의 tree 에서 일반 파일(100644 blob)이고 승인된 해시와 같은지 대조.
 *  2. receipt job: 1번을 통과한 워크플로에서 `needs: verify` 로 완료 뒤 별도 러너로 실행. 이 job 에만 id-token 권한을 주고
 *     PR 코드·스크립트·산출물·캐시를 쓰지 않는다(verify 에 권한을 주면 PR 코드가 토큰을 가져갈 수 있다).
 *  3. CI 성공: check_run_id 는 receipt job 의 것이다. 그 job 이 맞는지, 같은 attempt 의 verify 가 성공했고 최신인지 조회.
 *  4. 커밋: merge 커밋의 부모가 정확히 [현재 base, 검수 대상 head] 인지 확인(ref 는 이름일 뿐이다).
 *  5. 재실행·replay: jti 1회 사용 기록과 최신 run_attempt 확인.
 */
import { constants, type KeyObject, verify } from 'node:crypto';

export const MOCK_ISSUER = 'https://mock-oidc.invalid';
export const MOCK_AUDIENCE = 'white2-devloop-mock-receipt';
export const WORKFLOW_PATH = '.github/workflows/devloop-ci.yml';
export const MAX_LIFETIME_SEC = 600;
const MAX_TOKEN_CHARS = 8192;
// 잘못된 UTF-8 은 예외, BOM 은 JSON 오류
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const ID = /^[1-9][0-9]{0,19}$/;
const SHA = /^[0-9a-f]{40}$/;
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const HEAD_REF = /^claude\/devloop-[A-Za-z0-9._-]{1,100}$/;

/** 토큰이 아닌 독립 근거에서 얻은 값. id 는 10진 문자열 */
export interface ExpectedIdentity {
  repository: string;
  repositoryId: string;
  prNumber: string;
  headRef: string;
  runId: string;
  runAttempt: string;
  checkRunId: string;
  workflowSha: string;
}
export interface PinnedKey {
  kid: string;
  publicKey: KeyObject;
}
export type MockProofError =
  | 'INVALID_CONFIG' | 'MALFORMED' | 'HEADER_NOT_ALLOWED' | 'BAD_SIGNATURE' | 'ISSUER_MISMATCH' | 'AUDIENCE_MISMATCH'
  | 'INVALID_TIME' | 'NOT_YET_VALID' | 'EXPIRED' | 'MISSING_JTI' | 'IDENTITY_MISMATCH';
export type MockProofResult =
  | { ok: true; scope: 'signature_and_identity_only'; approval: 'not_evaluated'; jti: string; expiresAt: number }
  | { ok: false; error: MockProofError; claim?: string };

const fail = (error: MockProofError, claim?: string): MockProofResult => (claim ? { ok: false, error, claim } : { ok: false, error });

/** 표준형 base64url 이 아니면 null */
function decode(part: string): Buffer | null {
  const buf = Buffer.from(part, 'base64url');
  return part !== '' && buf.toString('base64url') === part ? buf : null;
}

function decodeObject(part: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(UTF8.decode(decode(part) ?? undefined));
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function validConfig(key: PinnedKey, e: ExpectedIdentity, nowSec: number): boolean {
  const k = key.publicKey;
  return key.kid !== '' && k.type === 'public' && k.asymmetricKeyType === 'rsa' && (k.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048
    && Number.isSafeInteger(nowSec) && nowSec > 0
    && REPO.test(e.repository) && HEAD_REF.test(e.headRef) && SHA.test(e.workflowSha)
    && [e.repositoryId, e.prNumber, e.runId, e.runAttempt, e.checkRunId].every((v) => typeof v === 'string' && ID.test(v));
}

export function verifyMockProof(token: string, key: PinnedKey, expected: ExpectedIdentity, nowSec: number): MockProofResult {
  if (!validConfig(key, expected, nowSec)) return fail('INVALID_CONFIG');
  if (typeof token !== 'string' || token.length > MAX_TOKEN_CHARS) return fail('MALFORMED');
  const parts = token.split('.');
  if (parts.length !== 3) return fail('MALFORMED');
  const [h, p, s] = parts;
  const header = decodeObject(h);
  const signature = decode(s);
  if (!header || !signature) return fail('MALFORMED');
  // 알고리즘·키·해석 방식은 토큰이 고르지 못한다(b64·crit·jwk 등 다른 필드 거부).
  if (Object.keys(header).sort().join() !== 'alg,kid,typ' || header.alg !== 'RS256' || header.typ !== 'JWT' || header.kid !== key.kid) return fail('HEADER_NOT_ALLOWED');
  const rsa = { key: key.publicKey, padding: constants.RSA_PKCS1_PADDING };
  if (!verify('sha256', Buffer.from(`${h}.${p}`), rsa, signature)) return fail('BAD_SIGNATURE');

  const claims = decodeObject(p);
  if (!claims) return fail('MALFORMED');
  if (claims.iss !== MOCK_ISSUER) return fail('ISSUER_MISMATCH');
  if (claims.aud !== MOCK_AUDIENCE) return fail('AUDIENCE_MISMATCH');

  const { iat, nbf, exp, jti } = claims;
  if (![iat, nbf, exp].every((t) => Number.isSafeInteger(t) && (t as number) > 0)) return fail('INVALID_TIME');
  const [issued, notBefore, expires] = [iat, nbf, exp] as number[];
  if (expires <= issued || expires <= notBefore || expires - issued > MAX_LIFETIME_SEC) return fail('INVALID_TIME');
  if (issued > nowSec || notBefore > nowSec) return fail('NOT_YET_VALID');
  if (expires <= nowSec) return fail('EXPIRED');
  if (typeof jti !== 'string' || jti === '') return fail('MISSING_JTI');

  const mergeRef = `refs/pull/${expected.prNumber}/merge`;
  const identity: Record<string, string> = {
    event_name: 'pull_request',
    repository_id: expected.repositoryId,
    ref: mergeRef,
    base_ref: 'main',
    head_ref: expected.headRef,
    run_id: expected.runId,
    run_attempt: expected.runAttempt,
    check_run_id: expected.checkRunId,
    workflow_ref: `${expected.repository}/${WORKFLOW_PATH}@${mergeRef}`,
    workflow_sha: expected.workflowSha,
  };
  for (const [name, value] of Object.entries(identity)) if (claims[name] !== value) return fail('IDENTITY_MISMATCH', name);
  return { ok: true, scope: 'signature_and_identity_only', approval: 'not_evaluated', jti, expiresAt: expires };
}
