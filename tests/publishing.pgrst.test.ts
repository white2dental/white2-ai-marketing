// 실제 HTTP: scripts/test-postgrest.sh 가 띄운 로컬 PostgREST 에 서비스 listPublishQueue 를 그대로 호출(모의 없음). 그 밖에서는 건너뜀
import { createHash, createHmac } from 'node:crypto';
import { PostgrestClient } from '@supabase/postgrest-js';
import { describe, expect, it } from 'vitest';
import { listPublishQueue } from '../src/services/publishingService';

const { PGRST_URL: url, PGRST_JWT_SECRET: key = '' } = process.env;
const b64 = (s: string) => Buffer.from(s).toString('base64url');
const uuid = (s: string) => createHash('md5').update(s).digest('hex').replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
function as(n: number) {
  const body = `${b64('{"alg":"HS256","typ":"JWT"}')}.${b64(JSON.stringify({ role: 'authenticated', sub: `00000000-0000-0000-0000-00000000000${n}`, exp: Date.now() / 1e3 + 600 }))}`;
  const jwt = `${body}.${createHmac('sha256', key).update(body).digest('base64url')}`;
  return listPublishQueue(new PostgrestClient(url!, { headers: { Authorization: `Bearer ${jwt}` } }) as never);
}
const batch = Array.from({ length: 205 }, (_, i) => uuid(`w2pg${i + 1}`)).sort().reverse(); // 같은 시각, id 내림차순

describe.skipIf(!url)('로컬 PostgREST 역할별 실제 응답 → 최종 분류', () => {
  it.each([[1, 'owner'], [4, 'editor'], [2, 'viewer']])('%i %s: 제목·준비·취소·철회·확인 불가, 200번째 경계', async (n) => {
    const r = await as(n);
    const ids = r.items.map((i) => i.id);
    const k = r.items.findIndex((i) => batch.includes(i.id)); // 더 최근 항목 수
    expect([r.items.length, r.older, k > 0]).toEqual([200, true, true]);
    expect(ids.slice(k)).toEqual(batch.slice(0, 200 - k)); // 200번째 = batch[199-k] 포함
    expect(ids).not.toContain(batch[200 - k]); // 201번째 제외
    const of = (s: string) => r.items.filter((i) => i.id === uuid(s)).map((i) => [i.state, i.title]);
    expect([of('w2pg-ready'), of('w2pg-cancelled'), of('w2pg-unverified')]).toEqual(
      [[['ready', '발행 관리 시험']], [['cancelled', '발행 관리 시험']], [['unverified', '발행 관리 시험']]]);
    expect(r.items.some((i) => i.state === 'withdrawn' && i.title)).toBe(true); // studio_test 철회 건
  });
  it.each([[3, '미승인'], [5, '비활성']])('%i %s: 0건', async (n) => {
    expect(await as(n)).toEqual({ items: [], older: false });
  });
});
