import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as Q from '../src/lib/publishing/queue';
import { MODULES } from '../src/modules/registry';
import { PUBLISH_PLAN_SELECT } from '../src/services/publishingService';

const read = (p: string) => readFileSync(p, 'utf8');
// 가상 시험 데이터
const row = (p: Partial<Q.PublishPlanRow>): Q.PublishPlanRow => ({
  id: 'p', content_id: 'c', channel: 'instagram_feed', account_ref: '시험 계정', branch: null, scheduled_at: null,
  status: 'draft', created_at: '2026-12-01T00:00:00Z', content: { title: '시험' }, manifest: { revocation: null }, ...p,
});
const rev = { revoked_at: '2026-12-02T00:00:00Z' };
const st = (p: Partial<Q.PublishPlanRow>) => Q.queueState(row(p));

describe('발행 준비 상태 — 게시됨과 혼동 금지', () => {
  it('철회 > 취소 > 준비, 객체·배열 임베드', () => {
    expect([st({}), st({ manifest: { revocation: [] } }), st({ status: 'cancelled' })]).toEqual(['ready', 'ready', 'cancelled']);
    expect([st({ manifest: { revocation: rev } }), st({ manifest: { revocation: [rev] } }),
      st({ status: 'cancelled', manifest: { revocation: rev } })]).toEqual(['withdrawn', 'withdrawn', 'withdrawn']);
  });
  it('매니페스트 null·revocation 누락은 준비가 아닌 확인 불가', () => {
    expect([st({ manifest: null }), st({ manifest: {} }), st({ status: 'cancelled', manifest: null })])
      .toEqual(['unverified', 'unverified', 'cancelled']);
  });
  it('라벨에 게시 완료 표현 없음, 범위 문구', () => {
    for (const l of Object.values(Q.QUEUE_STATE_LABELS)) expect(l).toMatch(/미게시/);
    expect(Q.scopeNote(200, true)).toMatch(/^최근 200건 기준.*미포함/);
    expect(Q.scopeNote(3, false)).toBe('전체 3건');
  });
});

describe('필터·정렬·집계', () => {
  const items = [
    row({ id: 'a', channel: 'threads', scheduled_at: '2026-12-20T00:00:00Z' }),
    row({ id: 'b', channel: 'youtube_community' }),
    row({ id: 'c', scheduled_at: '2026-12-19T00:00:00Z' }),
    row({ id: 'd', status: 'cancelled' }),
    row({ id: 'e', channel: 'facebook_page', manifest: { revocation: rev } }),
    row({ id: 'f', channel: 'threads', manifest: null }),
  ].map(Q.toQueueItem);
  const ids = (channel: Q.QueueFilter['channel'], state: Q.QueueFilter['state']) =>
    Q.filterQueue(items, { channel, state }).map((i) => i.id);
  it('우선 채널 → 예정 빠른 순, 조건부 채널은 뒤', () => expect(ids('all', 'all')).toEqual(['c', 'a', 'd', 'e', 'f', 'b']));
  it('채널·상태 필터와 집계', () => {
    expect([ids('instagram_feed', 'cancelled'), ids('all', 'withdrawn'), ids('all', 'unverified')]).toEqual([['d'], ['e'], ['f']]);
    expect(Q.countByState(items)).toEqual({ ready: 3, unverified: 1, withdrawn: 1, cancelled: 1 });
  });
});

describe('미연동·읽기 전용·역할별 조회', () => {
  it('모든 채널 미연동, 서비스는 조회만, 게시 버튼·Studio 코드 의존 없음', () => {
    expect(Object.values(Q.CHANNEL_CONNECTED).every((c) => c === false)).toBe(true);
    expect(read('src/services/publishingService.ts')).not.toMatch(/\.(insert|update|upsert|delete|rpc)\(|fetch\(/);
    expect(read('src/modules/publishing/PublishingPage.tsx')).not.toMatch(/게시하기|지금 발행|modules\/studio|studioService/);
  });
  it('역할별 조회는 로컬 DB 시험(같은 조인)으로 검증, 레지스트리 partial', () => {
    expect(read('supabase/tests/publishing_read_test.sql')).toContain(`-- PUBLISH_PLAN_SELECT: ${PUBLISH_PLAN_SELECT}\n`);
    expect(read('scripts/test-db.sh')).toMatch(/studio_test publishing_read_test/);
    expect(MODULES.find((x) => x.id === 'publishing')?.status).toBe('partial');
  });
});
