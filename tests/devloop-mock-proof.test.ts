// 키는 실행마다 새로 만들고, 토큰 원문이 출력되지 않도록 결과 객체만 비교한다.
import { createHmac, createPublicKey, generateKeyPairSync, type KeyObject, sign } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type ExpectedIdentity, MAX_LIFETIME_SEC, MOCK_AUDIENCE, MOCK_ISSUER, verifyMockProof } from '../netlify/lib/devloop/mockProof';

const rsa = () => generateKeyPairSync('rsa', { modulusLength: 2048 });
const main = rsa();
const other = rsa();
const KEY = { kid: 'mock-1', publicKey: main.publicKey };
const NOW = 1_800_000_000;
const EXPECTED: ExpectedIdentity = {
  repository: 'mock-org/mock-repo', repositoryId: '1001', prNumber: '7', headRef: 'claude/devloop-0a1b2c3d',
  runId: '2002', runAttempt: '2', checkRunId: '3003', workflowSha: 'a'.repeat(40),
};
const HEADER = { alg: 'RS256', typ: 'JWT', kid: KEY.kid };
const CLAIMS: Record<string, unknown> = {
  iss: MOCK_ISSUER, aud: MOCK_AUDIENCE, jti: 'mock-jti', iat: NOW - 60, nbf: NOW - 660, exp: NOW + 240,
  event_name: 'pull_request', repository_id: '1001', ref: 'refs/pull/7/merge', base_ref: 'main', head_ref: 'claude/devloop-0a1b2c3d',
  run_id: '2002', run_attempt: '2', check_run_id: '3003',
  workflow_ref: 'mock-org/mock-repo/.github/workflows/devloop-ci.yml@refs/pull/7/merge', workflow_sha: 'a'.repeat(40),
};

const b64 = (v: unknown) => (Buffer.isBuffer(v) ? v : Buffer.from(typeof v === 'string' ? v : JSON.stringify(v))).toString('base64url');
function token(claims: unknown = CLAIMS, header: unknown = HEADER, key: KeyObject = main.privateKey): string {
  const input = `${b64(header)}.${b64(claims)}`;
  return `${input}.${sign('sha256', Buffer.from(input), key).toString('base64url')}`;
}
const check = (t: string, expected = EXPECTED, now = NOW) => verifyMockProof(t, KEY, expected, now);
const withClaim = (name: string, value: unknown) => check(token({ ...CLAIMS, [name]: value }));

describe('서명 실행 신원(mock) 검증', () => {
  it('정상 증거도 서명·신원 범위만 반환한다', () => {
    expect(check(token())).toEqual({
      ok: true, scope: 'signature_and_identity_only', approval: 'not_evaluated', jti: 'mock-jti', expiresAt: NOW + 240,
    });
  });

  it('본문·서명 변경과 다른 키의 서명을 거부한다', () => {
    const [h, p, s] = token().split('.');
    const sig = Buffer.from(s, 'base64url');
    sig[0] ^= 1;
    const bad = { ok: false, error: 'BAD_SIGNATURE' };
    expect(check(`${h}.${b64({ ...CLAIMS, run_id: '9999' })}.${s}`)).toEqual(bad);
    expect(check(`${h}.${p}.${sig.toString('base64url')}`)).toEqual(bad);
    expect(check(token(CLAIMS, HEADER, other.privateKey))).toEqual(bad);
  });

  it('정상 키로 서명해도 허용하지 않은 헤더 값·필드를 거부한다', () => {
    const bad = { ok: false, error: 'HEADER_NOT_ALLOWED' };
    for (const patch of [{ alg: 'none' }, { alg: 'RS512' }, { typ: 'at+jwt' }, { kid: 'mock-2' }, { kid: undefined }, { crit: ['x'] },
      { b64: false }, { jwk: {} }]) {
      expect(check(token(CLAIMS, { ...HEADER, ...patch }))).toEqual(bad);
    }
    const input = `${b64({ ...HEADER, alg: 'HS256' })}.${b64(CLAIMS)}`;
    const pem = main.publicKey.export({ format: 'pem', type: 'spki' });
    expect(check(`${input}.${createHmac('sha256', pem).update(input).digest('base64url')}`)).toEqual(bad);
  });

  it('형식이 잘못된 토큰을 거부한다', () => {
    const t = token();
    const [h, p, s] = t.split('.');
    const cases = ['', 'a.b', `${t}.x`, `${h}.${p}.`, `${t}=`, ` ${t}`, `${b64('[]')}.${p}.${s}`, `${b64('{')}.${p}.${s}`,
      'a'.repeat(8193), token([]), token('not-json')];
    cases.forEach((c, i) => expect(check(c), `사례 ${i}`).toEqual({ ok: false, error: 'MALFORMED' }));
  });

  it('정상 키로 서명해도 잘못된 UTF-8·BOM 을 거부한다', () => {
    const bad = { ok: false, error: 'MALFORMED' };
    const raw = (v: object) => Buffer.from(JSON.stringify({ ...v, extra: '\xff' }), 'latin1');
    expect(withClaim('extra', '한글').ok).toBe(true);
    for (const t of [token(raw(CLAIMS)), token(CLAIMS, raw(HEADER)), token(`\ufeff${JSON.stringify(CLAIMS)}`)]) expect(check(t)).toEqual(bad);
  });

  it('고정 issuer·audience 가 아니면 거부한다(실제 GitHub 포함)', () => {
    for (const v of ['https://token.actions.githubusercontent.com', `${MOCK_ISSUER}/`, undefined]) {
      expect(withClaim('iss', v)).toEqual({ ok: false, error: 'ISSUER_MISMATCH' });
    }
    for (const v of ['other', [MOCK_AUDIENCE], undefined]) expect(withClaim('aud', v)).toEqual({ ok: false, error: 'AUDIENCE_MISMATCH' });
  });

  it('만료·미래 발급·누락·과도한 수명을 거부한다', () => {
    expect(check(token(), EXPECTED, NOW + 239).ok).toBe(true);
    expect(check(token(), EXPECTED, NOW + 240)).toEqual({ ok: false, error: 'EXPIRED' });
    expect(withClaim('nbf', NOW + 1)).toEqual({ ok: false, error: 'NOT_YET_VALID' });
    expect(withClaim('iat', NOW + 1)).toEqual({ ok: false, error: 'NOT_YET_VALID' });
    for (const name of ['iat', 'nbf', 'exp']) {
      for (const v of [undefined, null, String(NOW), NOW + 0.5, -1]) expect(withClaim(name, v)).toEqual({ ok: false, error: 'INVALID_TIME' });
    }
    expect(withClaim('exp', NOW - 60 + MAX_LIFETIME_SEC).ok).toBe(true);
    expect(withClaim('exp', NOW - 60 + MAX_LIFETIME_SEC + 1)).toEqual({ ok: false, error: 'INVALID_TIME' });
    for (const v of [undefined, '', 1]) expect(withClaim('jti', v)).toEqual({ ok: false, error: 'MISSING_JTI' });
  });

  it.each([
    ['event_name', 'pull_request_target'], ['repository_id', '1002'], ['ref', 'refs/heads/main'], ['base_ref', 'refs/heads/main'],
    ['head_ref', 'claude/devloop-0a1b2c3d-x'], ['run_id', '2003'], ['run_attempt', '1'], ['check_run_id', '3004'],
    ['workflow_ref', 'mock-org/mock-repo/.github/workflows/other.yml@refs/pull/7/merge'], ['workflow_sha', 'b'.repeat(40)],
  ])('%s 가 다르거나 없거나 문자열이 아니면 거부한다', (claim, wrong) => {
    const right = CLAIMS[claim];
    for (const v of [wrong, undefined, null, [right], Number(right)]) expect(withClaim(claim, v)).toEqual({ ok: false, error: 'IDENTITY_MISMATCH', claim });
  });

  it('기대값·키·시각 설정이 잘못되면 토큰을 보지 않고 거부한다', () => {
    const bad = { ok: false, error: 'INVALID_CONFIG' };
    for (const patch of [{ repositoryId: '' }, { prNumber: '07' }, { headRef: 'main' }, { runAttempt: '0' }, { workflowSha: 'main' }, { repository: 'x' }]) {
      expect(check(token(), { ...EXPECTED, ...patch })).toEqual(bad);
    }
    expect(check(token(), EXPECTED, NaN)).toEqual(bad);
    const weak = createPublicKey(generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey);
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey;
    for (const publicKey of [weak, ec, main.privateKey]) expect(verifyMockProof(token(), { ...KEY, publicKey }, EXPECTED, NOW)).toEqual(bad);
  });

  it('운영 코드에서 쓰지 않는다', () => {
    const users = ['netlify', 'src', 'scripts'].flatMap((d) => readdirSync(d, { recursive: true, encoding: 'utf8' }).map((f) => join(d, f)))
      .filter((f) => /\.(tsx?|m?js)$/.test(f) && !f.endsWith('mockProof.ts') && readFileSync(f, 'utf8').includes('mockProof'));
    expect(users).toEqual([]);
  });
});
