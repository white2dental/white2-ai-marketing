import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Rpc } from '../netlify/lib/worker/engine';
import {
  BACKGROUND_TICK_BUDGET_MS,
  SCHEDULER_CRON,
  SCHEDULE_CHECK_EVERY_MINUTES,
  SIGNATURE_HEADER,
  TRIGGER_MAX_AGE_MS,
  TRIGGER_PATH,
  runScheduledWorker,
  runSchedulerCheck,
  signTrigger,
  verifyTrigger,
  type WorkerRunReport,
} from '../netlify/lib/worker/scheduler';
import { CHAIN_MAX_RUNS, CHAIN_WINDOW_MS, handleKick, runWorkerChain } from '../netlify/lib/worker/kick';
import { config as schedulerConfig } from '../netlify/functions/collab-scheduler';
import { config as workerRunConfig } from '../netlify/functions/collab-worker-run';

const SECRET = 's'.repeat(40);
const RUN = '11111111-2222-4333-8444-555555555555';
const NONCE = 'a'.repeat(64);
const NOW = 1_800_000_000_000;
const body = (o: Record<string, unknown> = {}) => JSON.stringify({ v: 1, run_id: RUN, nonce: NONCE, ts: NOW, ...o });

type Call = { fn: string; args: Record<string, unknown>; timeoutMs?: number };
function fakeRpc(h: Record<string, (a: Record<string, unknown>) => unknown>) {
  const calls: Call[] = [];
  const rpc: Rpc = {
    async call<T>(fn: string, args: Record<string, unknown>, o?: { timeoutMs?: number }): Promise<T> {
      calls.push({ fn, args, timeoutMs: o?.timeoutMs });
      const f = h[fn];
      if (!f) throw new Error(`unexpected rpc ${fn}`);
      return (await f(args)) as T;
    },
  };
  return { rpc, calls };
}

describe('설정 정합성', () => {
  it('예약 함수 cron 은 5분 점검이며 상수와 같다 (서버 주기는 5의 배수만 허용)', () => {
    expect(schedulerConfig).toEqual({ schedule: '*/5 * * * *' });
    expect(SCHEDULER_CRON).toBe(`*/${SCHEDULE_CHECK_EVERY_MINUTES} * * * *`);
    expect(schedulerConfig.schedule).toBe(SCHEDULER_CRON);
  });
  it('예약 함수 config 는 소스에서 문자열 리터럴이다 (Netlify 정적 분석: import 상수면 예약 함수로 등록되지 않음 — 2-C 핫픽스 회귀 방지)', () => {
    // 최종 확인은 실제 빌드 manifest 검증(scripts/verify-netlify-functions.mjs). 여기서는 소스 형태 회귀만 막는다
    const src = readFileSync('netlify/functions/collab-scheduler.ts', 'utf8');
    const decl = src.match(/export const config\s*=\s*\{([^}]*)\}/);
    expect(decl?.[1].trim()).toBe(`schedule: '${SCHEDULER_CRON}'`);
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(code).not.toMatch(/\bSCHEDULER_CRON\b/);
    expect(src).not.toMatch(/export const config\s*=\s*\{[^}]*\bpath\b/);
  });
  it('워커는 백그라운드 함수 + 고정 경로 + POST 만 + IP·도메인별 호출 제한, 실행 예산은 15분 제한보다 충분히 작음', () => {
    expect(workerRunConfig).toEqual({ path: TRIGGER_PATH, background: true, method: 'POST',
      rateLimit: { windowLimit: 10, windowSize: 60, aggregateBy: ['ip', 'domain'], action: 'rate_limit' } });
    expect(BACKGROUND_TICK_BUDGET_MS).toBeLessThanOrEqual(5 * 60_000);
  });
});

describe('트리거 서명 검증 (재전송 방지의 1단계, 2단계는 DB 1회용 nonce)', () => {
  it('정상 서명 통과', () => {
    const b = body();
    expect(verifyTrigger(SECRET, b, signTrigger(SECRET, b), NOW)).toEqual({ ok: true, payload: { v: 1, run_id: RUN, nonce: NONCE, ts: NOW } });
  });
  it('비밀 미설정·짧은 비밀 → NOT_CONFIGURED (실행 안 함)', () => {
    const b = body();
    expect(verifyTrigger(null, b, signTrigger(SECRET, b), NOW)).toMatchObject({ ok: false, reason: 'NOT_CONFIGURED' });
    expect(verifyTrigger('short', b, signTrigger('short', b), NOW)).toMatchObject({ ok: false, reason: 'NOT_CONFIGURED' });
  });
  it('서명 없음·형식 오류·다른 비밀·본문 변조 → BAD_SIGNATURE', () => {
    const b = body();
    expect(verifyTrigger(SECRET, b, null, NOW)).toMatchObject({ reason: 'BAD_SIGNATURE' });
    expect(verifyTrigger(SECRET, b, 'v1=xyz', NOW)).toMatchObject({ reason: 'BAD_SIGNATURE' });
    expect(verifyTrigger(SECRET, b, signTrigger('t'.repeat(40), b), NOW)).toMatchObject({ reason: 'BAD_SIGNATURE' });
    expect(verifyTrigger(SECRET, body({ run_id: '99999999-2222-4333-8444-555555555555' }), signTrigger(SECRET, b), NOW))
      .toMatchObject({ reason: 'BAD_SIGNATURE' });
  });
  it('5분이 지난(또는 미래의) 서명 → STALE', () => {
    const b = body();
    expect(verifyTrigger(SECRET, b, signTrigger(SECRET, b), NOW + TRIGGER_MAX_AGE_MS + 1)).toMatchObject({ reason: 'STALE' });
    expect(verifyTrigger(SECRET, b, signTrigger(SECRET, b), NOW - TRIGGER_MAX_AGE_MS - 1)).toMatchObject({ reason: 'STALE' });
    expect(verifyTrigger(SECRET, b, signTrigger(SECRET, b), NOW + TRIGGER_MAX_AGE_MS)).toMatchObject({ ok: true });
  });
  it('서명은 맞아도 형식이 틀리면 MALFORMED, 큰 본문은 TOO_LARGE', () => {
    for (const b of [body({ v: 2 }), body({ run_id: 'x' }), body({ nonce: 'A'.repeat(64) }), body({ ts: 'now' }), '{not json']) {
      expect(verifyTrigger(SECRET, b, signTrigger(SECRET, b), NOW)).toMatchObject({ ok: false, reason: 'MALFORMED' });
    }
    const big = body({ pad: 'x'.repeat(3000) });
    expect(verifyTrigger(SECRET, big, signTrigger(SECRET, big), NOW)).toMatchObject({ reason: 'TOO_LARGE' });
  });
});

const DEPLOY = { id: 'dep-1', context: 'production', published: true };
const POLL_DUE = { due: true, reason: null, run_id: RUN, nonce: NONCE, slot_at: '2027-01-01T00:15:00Z' };

describe('예약 함수 점검', () => {
  it('차례 아님 → 신호만 남기고 전송 없음 (배포 정보 전달)', async () => {
    const f = fakeRpc({ svc_sched_poll: () => ({ due: false, reason: 'SCHEDULE_DISABLED' }) });
    let sent = 0;
    const r = await runSchedulerCheck({ rpc: f.rpc, secret: SECRET, siteUrl: 'https://x.netlify.app', deploy: DEPLOY,
      fetchFn: async () => { sent++; return new Response(null, { status: 202 }); } });
    expect(r).toEqual({ dispatched: false, reason: 'SCHEDULE_DISABLED' });
    expect(sent).toBe(0);
    expect(f.calls[0].args).toEqual({ p_deploy_id: 'dep-1', p_deploy_context: 'production', p_published: true, p_trigger_ready: true });
    expect(f.calls[0].timeoutMs).toBe(8_000);
  });

  it('차례 → 서명된 트리거를 백그라운드 경로로 1회 전송, 서명은 워커 검증을 통과', async () => {
    const f = fakeRpc({ svc_sched_poll: () => POLL_DUE });
    const sent: Array<{ url: string; init: RequestInit }> = [];
    const r = await runSchedulerCheck({ rpc: f.rpc, secret: SECRET, siteUrl: 'https://x.netlify.app/', deploy: DEPLOY, now: () => NOW,
      fetchFn: async (url, init) => { sent.push({ url, init }); return new Response(null, { status: 202 }); } });
    expect(r).toMatchObject({ dispatched: true, run_id: RUN });
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe(`https://x.netlify.app${TRIGGER_PATH}`);
    expect(sent[0].init.redirect).toBe('manual');
    const sig = (sent[0].init.headers as Record<string, string>)[SIGNATURE_HEADER];
    expect(verifyTrigger(SECRET, String(sent[0].init.body), sig, NOW)).toMatchObject({ ok: true, payload: { run_id: RUN, nonce: NONCE } });
    expect(String(sent[0].init.body)).not.toContain(SECRET);
  });

  it('트리거 준비 여부(비밀·https 주소)만 서버에 알림 — 값은 보내지 않음', async () => {
    for (const [deps, ready] of [
      [{ secret: SECRET, siteUrl: 'https://x.netlify.app' }, true],
      [{ secret: null, siteUrl: 'https://x.netlify.app' }, false],
      [{ secret: 'short', siteUrl: 'https://x.netlify.app' }, false],
      [{ secret: SECRET, siteUrl: 'http://x.netlify.app' }, false],
      [{ secret: SECRET, siteUrl: null }, false],
    ] as const) {
      const f = fakeRpc({ svc_sched_poll: () => ({ due: false, reason: ready ? 'SLOT_DONE' : 'TRIGGER_NOT_CONFIGURED' }) });
      await runSchedulerCheck({ rpc: f.rpc, ...deps, deploy: DEPLOY, fetchFn: async () => new Response(null, { status: 202 }) });
      expect(f.calls[0].args.p_trigger_ready).toBe(ready);
      expect(JSON.stringify(f.calls[0].args)).not.toContain(SECRET);
    }
  });

  for (const [name, deps, reason] of [
    ['비밀 미설정', { secret: null, siteUrl: 'https://x.netlify.app' }, 'TRIGGER_SECRET_NOT_CONFIGURED'],
    ['http 주소', { secret: SECRET, siteUrl: 'http://x.netlify.app' }, 'SITE_URL_NOT_AVAILABLE'],
    ['주소 없음', { secret: SECRET, siteUrl: null }, 'SITE_URL_NOT_AVAILABLE'],
  ] as const) {
    it(`${name} → 전송하지 않고 실행을 닫음(${reason})`, async () => {
      const f = fakeRpc({ svc_sched_poll: () => POLL_DUE, svc_sched_abandon: () => ({ ok: true }) });
      let sent = 0;
      const r = await runSchedulerCheck({ rpc: f.rpc, ...deps, deploy: DEPLOY, fetchFn: async () => { sent++; return new Response(null, { status: 202 }); } });
      expect(r).toMatchObject({ dispatched: false, reason });
      expect(sent).toBe(0);
      expect(f.calls.find((c) => c.fn === 'svc_sched_abandon')!.args).toEqual({ p_run_id: RUN, p_reason: reason });
    });
  }

  it('202 가 아닌 응답(예: 404 미배포, 500) → 실행 닫음', async () => {
    for (const status of [404, 500, 200, 301]) {
      const f = fakeRpc({ svc_sched_poll: () => POLL_DUE, svc_sched_abandon: () => ({ ok: true }) });
      const r = await runSchedulerCheck({ rpc: f.rpc, secret: SECRET, siteUrl: 'https://x.netlify.app', deploy: DEPLOY,
        fetchFn: async () => new Response(null, { status }) });
      expect(r).toMatchObject({ dispatched: false, reason: `TRIGGER_HTTP_${status}` });
    }
  });

  it('전송 실패·무응답 → 실행 닫음(늦게 도착해도 서버가 시작 거부), 닫기 실패도 예외 없음', async () => {
    const f = fakeRpc({ svc_sched_poll: () => POLL_DUE, svc_sched_abandon: () => { throw new Error('db down'); } });
    const r = await runSchedulerCheck({ rpc: f.rpc, secret: SECRET, siteUrl: 'https://x.netlify.app', deploy: DEPLOY,
      fetchFn: async () => { throw new TypeError('fetch failed'); } });
    expect(r).toMatchObject({ dispatched: false, reason: 'TRIGGER_SEND_FAILED' });
  });
});

function workerRpc(over: Record<string, (a: Record<string, unknown>) => unknown> = {}) {
  return fakeRpc({
    svc_sched_start: () => ({ ok: true, run_id: RUN, mode: 'mock' }),
    // 서버 판정 흉내: not_started → skipped, error → failed, tick_done → completed
    svc_sched_finish: (a) => ({ ok: true, status: a.p_kind === 'not_started' ? 'skipped' : a.p_kind === 'error' ? 'failed' : 'completed',
                               outcome: a.p_kind === 'tick_done' ? 'no_work' : a.p_kind, reason: a.p_reason ?? null }),
    svc_sched_begin_tick: () => ({ started: false, reason: 'ALREADY_RUNNING', message: '다른 워커 실행이 진행 중입니다.' }),
    ...over,
  });
}
const signed = (b = body()) => ({ body: b, signature: signTrigger(SECRET, b) });
const AGENTS = [{ code: 'claude-main', token: 't1' }];

describe('백그라운드 워커', () => {
  it('서명 실패·오래된 요청 → DB 를 건드리지 않고 거부', async () => {
    const f = workerRpc();
    expect(await runScheduledWorker({ body: body(), signature: 'v1=' + '0'.repeat(64) },
      { rpc: f.rpc, secret: SECRET, agents: AGENTS, providerFor: () => null, now: () => NOW })).toMatchObject({ accepted: false, reason: 'BAD_SIGNATURE' });
    expect(await runScheduledWorker(signed(), { rpc: f.rpc, secret: SECRET, agents: AGENTS, providerFor: () => null, now: () => NOW + 400_000 }))
      .toMatchObject({ accepted: false, reason: 'STALE' });
    expect(await runScheduledWorker(signed(), { rpc: f.rpc, secret: null, agents: AGENTS, providerFor: () => null, now: () => NOW }))
      .toMatchObject({ accepted: false, reason: 'NOT_CONFIGURED' });
    expect(f.calls).toHaveLength(0);
  });

  it('서버가 nonce 를 거부(재전송·플랫폼 재시도) → tick 시작하지 않음', async () => {
    const f = workerRpc({ svc_sched_start: () => ({ ok: false, reason: 'ALREADY_STARTED_OR_CLOSED' }) });
    const r = await runScheduledWorker(signed(), { rpc: f.rpc, secret: SECRET, agents: AGENTS, providerFor: () => null, now: () => NOW });
    expect(r).toMatchObject({ accepted: false, reason: 'ALREADY_STARTED_OR_CLOSED' });
    expect(f.calls.map((c) => c.fn)).toEqual(['svc_sched_start']);
    expect(f.calls[0].args).toEqual({ p_run_id: RUN, p_nonce: NONCE });
  });

  it('시작 RPC 실패(처리 여부 불명) → 실행하지 않음, 예외 없음', async () => {
    const f = workerRpc({ svc_sched_start: () => { throw new Error('timeout'); } });
    const r = await runScheduledWorker(signed(), { rpc: f.rpc, secret: SECRET, agents: AGENTS, providerFor: () => null, now: () => NOW });
    expect(r).toMatchObject({ accepted: false, reason: 'START_RPC_FAILED' });
    expect(f.calls.some((c) => c.fn === 'svc_sched_begin_tick' || c.fn === 'svc_worker_begin_tick')).toBe(false);
  });

  it('워커 토큰 없음 → 실행 실패로 기록(tick 없음)', async () => {
    const f = workerRpc();
    const r = await runScheduledWorker(signed(), { rpc: f.rpc, secret: SECRET, agents: [], providerFor: () => null, now: () => NOW });
    expect(r).toMatchObject({ accepted: true, status: 'failed', reason: 'WORKER_TOKENS_NOT_CONFIGURED' });
    expect(f.calls.find((c) => c.fn === 'svc_sched_finish')!.args).toMatchObject({ p_kind: 'error', p_reason: 'WORKER_TOKENS_NOT_CONFIGURED' });
  });

  it('수동 실행과 경쟁: tick 을 시작하지 못하면 skipped 로 기록(다음 슬롯으로 이월)', async () => {
    const f = workerRpc();
    const r = await runScheduledWorker(signed(), { rpc: f.rpc, secret: SECRET, agents: AGENTS, providerFor: () => null, now: () => NOW });
    expect(r).toMatchObject({ accepted: true, status: 'skipped', reason: 'ALREADY_RUNNING' });
    // 정기 tick 은 원자적 시작 함수로만 시작(일반 begin 사용 안 함), 실행 기록 id 전달
    expect(f.calls.find((c) => c.fn === 'svc_sched_begin_tick')!.args).toEqual({ p_run_id: RUN, p_lease_seconds: 120 });
    expect(f.calls.some((c) => c.fn === 'svc_worker_begin_tick')).toBe(false);
    expect(f.calls.find((c) => c.fn === 'svc_sched_finish')!.args).toMatchObject({ p_kind: 'not_started', p_reason: 'ALREADY_RUNNING' });
  });

  it('정상: 원자적 시작으로 tick 실행 → 종료 보고(tick_done), 상태는 서버 응답', async () => {
    const f = workerRpc({
      svc_sched_begin_tick: () => ({ started: true, tick_id: 'tick-1', mode: 'mock',
        config: { enabled: true, mode: 'mock', emergency_stop: false, max_tasks_per_tick: 0, max_reviews_per_tick: 0, auto_review: false,
                  tick_interval_minutes: 15, call_timeout_seconds: 25, max_output_tokens: 500, max_review_calls: 2 } }),
      svc_worker_end_tick: () => ({ ok: true }),
    });
    const r = await runScheduledWorker(signed(), { rpc: f.rpc, secret: SECRET, agents: AGENTS, providerFor: () => null, now: () => NOW });
    expect(r).toMatchObject({ accepted: true, status: 'completed', outcome: 'no_work', tick: { tick_id: 'tick-1' } });
    expect(f.calls.find((c) => c.fn === 'svc_sched_finish')!.args).toMatchObject({ p_kind: 'tick_done', p_reason: null });
  });

  it('엔진은 완료라고 해도 서버가 실패로 판정하면 실패(예: 작업 실패·과금 불확실) — 보고로 성공을 주장할 수 없음', async () => {
    const f = workerRpc({
      svc_sched_begin_tick: () => ({ started: true, tick_id: 'tick-1', mode: 'live',
        config: { enabled: true, mode: 'live', emergency_stop: false, max_tasks_per_tick: 0, max_reviews_per_tick: 0, auto_review: false,
                  tick_interval_minutes: 15, call_timeout_seconds: 25, max_output_tokens: 500, max_review_calls: 2 } }),
      svc_worker_end_tick: () => ({ ok: true }),
      svc_sched_finish: () => ({ ok: true, status: 'failed', outcome: 'uncertain', reason: 'BILLING_UNCERTAIN' }),
    });
    const r = await runScheduledWorker(signed(), { rpc: f.rpc, secret: SECRET, agents: AGENTS, providerFor: () => null, now: () => NOW });
    expect(r).toMatchObject({ accepted: true, status: 'failed', outcome: 'uncertain', reason: 'BILLING_UNCERTAIN' });
  });

  it('종료 기록 실패·거부 → 상태 없음(성공 표시 금지)', async () => {
    for (const fin of [() => { throw new Error('db down'); }, () => ({ ok: false, reason: 'NOT_RUNNING' })]) {
      const f = workerRpc({
        svc_sched_begin_tick: () => ({ started: true, tick_id: 'tick-1', mode: 'mock',
          config: { enabled: true, mode: 'mock', emergency_stop: false, max_tasks_per_tick: 0, max_reviews_per_tick: 0, auto_review: false,
                    tick_interval_minutes: 15, call_timeout_seconds: 25, max_output_tokens: 500, max_review_calls: 2 } }),
        svc_worker_end_tick: () => ({ ok: true }),
        svc_sched_finish: fin,
      });
      const r = await runScheduledWorker(signed(), { rpc: f.rpc, secret: SECRET, agents: AGENTS, providerFor: () => null, now: () => NOW });
      expect(r.status).toBeUndefined();
      expect(['FINISH_RPC_FAILED', 'NOT_RUNNING']).toContain(r.reason);
    }
  });

  it('엔진 예외·종료 기록 실패에도 예외를 던지지 않음(플랫폼 재시도 방지)', async () => {
    const f = workerRpc({
      svc_sched_begin_tick: () => { throw new Error('boom'); },
    });
    const r = await runScheduledWorker(signed(), { rpc: f.rpc, secret: SECRET, agents: AGENTS, providerFor: () => null, now: () => NOW });
    expect(r).toMatchObject({ accepted: true, status: 'failed' });
    expect(f.calls.find((c) => c.fn === 'svc_sched_finish')!.args).toMatchObject({ p_kind: 'error' });
    expect(String(f.calls.find((c) => c.fn === 'svc_sched_finish')!.args.p_reason)).toContain('WORKER_ERROR');
  });
});

it('서명 헤더 이름은 소문자(HTTP 헤더 정규화와 무관하게 일치)', () => expect(SIGNATURE_HEADER).toBe(SIGNATURE_HEADER.toLowerCase()));

describe('자동 제작 즉시 실행', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('로그인·권한을 확인한 뒤에만 차례를 묻고, 할 일이 없으면 부르지 않는다', async () => {
    vi.stubEnv('SUPABASE_URL', 'https://db.example');
    vi.stubEnv('SUPABASE_ANON_KEY', 'anon');
    const go = async (role: string | null, token = true, due = true) => {
      const f = fakeRpc({ svc_sched_kick: () => (due ? POLL_DUE : { due: false, reason: 'NO_WORK' }) });
      const sent: string[] = [];
      const res = await handleKick(new Request('https://x.example/api/studio-kick', { method: 'POST', headers: token ? { authorization: 'Bearer t' } : {} }), {
        rpc: f.rpc, secret: SECRET, siteUrl: 'https://x.example', deploy: DEPLOY,
        fetchFn: async (url) => {
          if (url.startsWith('https://db.example')) return role ? Response.json({ user_id: 'u', role, is_active: true }) : new Response(null, { status: 401 });
          sent.push(url);
          return new Response(null, { status: 202 });
        } });
      return [res.status, f.calls.length, sent.length];
    };
    expect(await go('editor', false)).toEqual([401, 0, 0]);
    expect(await go(null)).toEqual([401, 0, 0]);
    expect(await go('viewer')).toEqual([403, 0, 0]);
    expect(await go('editor')).toEqual([202, 1, 1]);
    expect(await go('owner', true, false)).toEqual([202, 1, 0]);
  });
  it('이어서 실행: 문제없이 처리한 것이 있을 때만, 정한 횟수·시간 안에서만', async () => {
    const chain = async (kinds: string[], o: { status?: string; kick?: () => unknown; step?: number } = {}) => {
      let t = NOW;
      const f = fakeRpc({ svc_sched_kick: o.kick ?? (() => POLL_DUE) });
      const signed: boolean[] = [];
      const runs = await runWorkerChain({ body: 'first', signature: null }, { rpc: f.rpc, secret: SECRET, agents: [], providerFor: () => null, now: () => t }, DEPLOY, async (req) => {
        if (req.body !== 'first') signed.push(verifyTrigger(SECRET, req.body, req.signature, t).ok);
        t += o.step ?? 0;
        return { accepted: true, reason: null, status: o.status ?? 'completed', tick: { started: true, events: kinds.map((kind) => ({ kind, detail: '' })) } } as unknown as WorkerRunReport;
      });
      expect(signed).toEqual(Array(runs.length - 1).fill(true));
      return [runs.length, f.calls.length];
    };
    expect(await chain(['skipped'])).toEqual([1, 0]);
    expect(await chain(['executed'], { status: 'failed' })).toEqual([1, 0]);
    expect(await chain(['executed'], { kick: () => ({ due: false, reason: 'NO_WORK' }) })).toEqual([1, 1]);
    expect(await chain(['reviewed'], { kick: () => { throw new Error('x'); } })).toEqual([1, 1]);
    expect(await chain(['executed'])).toEqual([CHAIN_MAX_RUNS, CHAIN_MAX_RUNS - 1]);
    expect(await chain(['executed'], { step: 240_000 })).toEqual([3, 2]);
    expect(CHAIN_WINDOW_MS + BACKGROUND_TICK_BUDGET_MS).toBeLessThan(15 * 60_000);
  });
});
