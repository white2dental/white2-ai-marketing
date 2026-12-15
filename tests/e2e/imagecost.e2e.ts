// 이미지 비용 가드 E2E(로컬 PostgreSQL): 동시 세션 경합 + 실행 순서↔DB. 가짜 공급사·가상 단가만. ./scripts/test-worker-e2e.sh
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ImageCallError, runGuardedImageCall, type GuardedImageProvider } from '../../netlify/lib/studio/imageCostGuard';
import { e2eEnabled, pgRpc, sql } from './pgRpc';

const OWNER = '00000000-0000-0000-0000-0000000000f1';
const content = () =>
  sql(`with c as (insert into public.contents (content_type, title) values ('image', '[E2E] 이미지 가드') returning id)
       insert into public.studio_briefs (content_id, deliverable, brand, purpose, channel, formats, stage)
       select id, 'ad_image', '시험', '시험', 'other', '[{"ratio":"1:1","width":1080,"height":1080}]', 'production' from c
       returning content_id;`).split('\n').pop()!;
const reserve = (key: string, contentId: string) =>
  pgRpc.call<{ ok: boolean; error?: string; reservation_id?: string }>('svc_image_reserve', {
    p_request_key: key, p_content_id: contentId, p_provider: 'e2e_img', p_model_code: 'e2e-model', p_size: '1024x1024',
    p_quality: 'high', p_image_count: 1,
  });
const fake = (impl: GuardedImageProvider['generate']): GuardedImageProvider => ({ id: 'e2e_img', generate: impl });

describe.runIf(e2eEnabled)('이미지 비용 가드 E2E', () => {
  // 앞선 E2E 가 공유 워커 비상 정지를 켜 둘 수 있다(켜져 있으면 이미지도 WORKER_EMERGENCY_STOP 으로 막힘) → 잠시 끄고 원복
  let workerStop = 'false';
  afterAll(() => {
    sql(`update public.system_settings set value = jsonb_set(value, '{emergency_stop}', '${workerStop}') where key = 'automation.worker';`);
  });
  beforeAll(() => {
    workerStop = sql(`select coalesce(value ->> 'emergency_stop', 'false') from public.system_settings where key = 'automation.worker';`) === 'true' ? 'true' : 'false';
    sql(`update public.system_settings set value = jsonb_set(value, '{emergency_stop}', 'false') where key = 'automation.worker';`);
    sql(`insert into auth.users (id, email) values ('${OWNER}', 'img-owner@e2e') on conflict do nothing;
         insert into public.admin_users (user_id, email, role, is_active) values ('${OWNER}', 'img-owner@e2e', 'owner', true) on conflict do nothing;
         set role authenticated; select set_config('request.jwt.claim.sub', '${OWNER}', false);
         select public.image_cost_register_price('e2e_img', 'e2e-model', '1024x1024', 'high', 'per_image', 'KRW',
           '{"per_image":100}', 'e2e-v1', 'https://example.invalid/pricing', current_date, '[E2E] 가상 단가');
         reset role;
         update public.system_settings set value = value || '{"enabled":true,"usd_krw_rate":1400,"per_call_max_krw":1000,
           "per_job_krw":1000,"daily_krw":300,"monthly_krw":10000,"by_provider_monthly_krw":{"e2e_img":10000},"max_calls_per_job":5}'::jsonb
          where key = 'image.cost_guard';`);
  });

  it('동시 세션: 같은 콘텐츠 8건 동시 예약 → 1건만 성공', async () => {
    const c = content();
    const rs = await Promise.all(Array.from({ length: 8 }, (_, i) => reserve(`e2e-same-${i}-key`, c)));
    expect(rs.filter((r) => r.ok)).toHaveLength(1);
    expect(new Set(rs.filter((r) => !r.ok).map((r) => r.error))).toEqual(new Set(['CALL_IN_PROGRESS']));
    const ok = rs.find((r) => r.ok)!;
    sql(`set role service_role; select public.svc_image_settle('${ok.reservation_id}', '${`e2e-same-${rs.indexOf(ok)}-key`}', 'released');`);
  });

  it('동시 세션: 서로 다른 콘텐츠 8건 동시 예약 → 일 한도(300원 = 3장) 안에서만 성공', async () => {
    const ids = Array.from({ length: 8 }, () => content());
    const rs = await Promise.all(ids.map((c, i) => reserve(`e2e-day-${i}-key`, c)));
    expect(rs.filter((r) => r.ok)).toHaveLength(3);
    expect(new Set(rs.filter((r) => !r.ok).map((r) => r.error))).toEqual(new Set(['DAILY_LIMIT']));
    // 정리: 호출하지 않았으므로 해제(0원)
    rs.forEach((r, i) => r.ok && sql(`set role service_role; select public.svc_image_settle('${r.reservation_id}', 'e2e-day-${i}-key', 'released');`));
  });

  it('서버 실행 순서 + DB: 성공은 committed, 응답 불명은 uncertain 후 같은 공급사 재호출 차단', async () => {
    const c1 = content();
    const ok = await runGuardedImageCall(pgRpc, fake(async () => ({ images: [{}], usage: { images: 1 }, providerRequestId: 'e2e-1' })), {
      requestKey: 'e2e-run-ok-01', contentId: c1, provider: 'e2e_img', modelCode: 'e2e-model', size: '1024x1024', quality: 'high',
      imageCount: 1, concept: '밝은 대기실',
    });
    expect(ok.ok).toBe(true);
    const c2 = content();
    const bad = await runGuardedImageCall(pgRpc, fake(async () => { throw new ImageCallError('HTTP_502', 'unknown'); }), {
      requestKey: 'e2e-run-bad-01', contentId: c2, provider: 'e2e_img', modelCode: 'e2e-model', size: '1024x1024', quality: 'high',
      imageCount: 1, concept: '밝은 대기실',
    });
    expect(bad).toMatchObject({ ok: false, billing: 'uncertain' });
    const after = await reserve('e2e-after-uncertain', content());
    expect(after).toMatchObject({ ok: false, error: 'PROVIDER_BILLING_UNCERTAIN' });
    const st = sql(`select status || ':' || coalesce(actual_krw::text, '') from public.image_cost_reservations
                     where request_key in ('e2e-run-ok-01', 'e2e-run-bad-01') order by request_key;`).split('\n');
    expect(st).toEqual(['uncertain:100.00', 'committed:100.00']);
  });
});
