import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as Q from '../src/lib/publishing/queue';
import { MODULES } from '../src/modules/registry';

const read = (p: string) => readFileSync(p, 'utf8');
// 가상 시험 데이터
const row = (p: Partial<Q.PublishPlanRow>): Q.PublishPlanRow => ({
  id: 'p', content_id: 'c', channel: 'instagram_feed', account_ref: '시험 계정', branch: null, scheduled_at: null,
  status: 'draft', created_at: '2026-12-01T00:00:00Z', content: { title: '시험' }, manifest: { revocation: null }, ...p,
});
const rev = { revoked_at: '2026-12-02T00:00:00Z' };

describe('발행 준비 상태 — 게시됨과 혼동 금지', () => {
  it('draft=준비, cancelled=취소(철회보다 우선), 철회 매니페스트=승인 철회', () => {
    expect(Q.queueState(row({}))).toBe('ready');
    expect(Q.queueState(row({ status: 'cancelled', manifest: { revocation: rev } }))).toBe('cancelled');
    expect(Q.queueState(row({ manifest: { revocation: rev } }))).toBe('withdrawn');
    expect(Q.queueState(row({ manifest: { revocation: [rev] } }))).toBe('withdrawn');
  });
  it('라벨에 게시 완료 표현 없음, 누락 값 표시', () => {
    for (const l of Object.values(Q.QUEUE_STATE_LABELS)) expect(l).not.toMatch(/게시됨|게시 완료|발행 완료/);
    const i = Q.toQueueItem(row({ account_ref: ' ', content: null }));
    expect([i.account, i.contentTitle]).toEqual(['계정 미지정', '(제목 확인 실패)']);
  });
});

describe('필터·정렬', () => {
  const items = [
    row({ id: 'a', channel: 'threads', scheduled_at: '2026-12-20T00:00:00Z' }),
    row({ id: 'b', channel: 'youtube_community' }),
    row({ id: 'c', scheduled_at: '2026-12-19T00:00:00Z' }),
    row({ id: 'd', status: 'cancelled' }),
    row({ id: 'e', channel: 'facebook_page', manifest: { revocation: rev } }),
  ].map(Q.toQueueItem);
  const ids = (f: Q.QueueFilter) => Q.filterQueue(items, f).map((i) => i.id);
  it('우선 채널 → 예정 빠른 순, 조건부 채널은 뒤', () => expect(ids({ channel: 'all', state: 'all' })).toEqual(['c', 'a', 'd', 'e', 'b']));
  it('채널·상태 필터와 집계', () => {
    expect(ids({ channel: 'instagram_feed', state: 'cancelled' })).toEqual(['d']);
    expect(ids({ channel: 'all', state: 'withdrawn' })).toEqual(['e']);
    expect(Q.countByState(items)).toEqual({ ready: 3, withdrawn: 1, cancelled: 1 });
  });
});

describe('미연동·읽기 전용 경계', () => {
  it('모든 채널 미연동, 서비스는 조회만, 페이지는 게시 버튼·Studio 코드 의존 없음', () => {
    expect(Object.values(Q.CHANNEL_CONNECTIONS).every((c) => c === 'not_connected')).toBe(true);
    const svc = read('src/services/publishingService.ts');
    expect(svc).toMatch(/\.select\(/);
    expect(svc).not.toMatch(/\.(insert|update|upsert|delete|rpc)\(|fetch\(/);
    const page = read('src/modules/publishing/PublishingPage.tsx');
    expect(page).not.toMatch(/게시하기|지금 발행|modules\/studio|studioService/);
  });
  it('역할별 읽기: 기존 RLS(viewer 이상) 재사용, 직접 쓰기 권한 없음', () => {
    const m = read('supabase/migrations/20261211000100_content_studio.sql');
    expect(m).toMatch(/policy studio_publish_plans_select on public\.studio_publish_plans for select to authenticated\s+using \(\(select private\.is_admin\(\)\)\)/);
    expect(m).not.toMatch(/grant (insert|update|delete)[^;]*studio_publish_plans/);
    expect(read('supabase/migrations/20261207000200_security_rls.sql')).toMatch(/private\.is_admin\(\)[\s\S]*?has_min_role\('viewer'\)/);
    expect(MODULES.find((x) => x.id === 'publishing')?.status).toBe('partial');
  });
});
