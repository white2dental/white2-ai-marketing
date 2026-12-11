#!/usr/bin/env node
/**
 * Netlify 실제 빌드 결과(함수 manifest) 검증 — Phase 2-C 핫픽스 (docs/AUTOMATION.md 11-5절)
 *
 * 소스 단위 테스트가 아니라 Netlify 빌드가 만든 .netlify/functions/manifest.json 을 읽어 확인한다.
 *   1) collab-scheduler: schedule 이 SCHEDULER_CRON('*\/5 * * * *')과 같고, 경로(routes)가 없다 → 예약 함수로 등록.
 *   2) collab-worker-run: background, 경로 /api/collab-worker-run, POST 만, 분당 10회(ip·domain) rate limit.
 *   3) 그 밖의 함수는 schedule 이 없다(의도하지 않은 예약 함수 금지).
 *
 * 사용법(네트워크·Netlify 계정 불필요, 게시하지 않음):
 *   npx netlify-cli@<버전> build --offline --context production   # .netlify/functions/manifest.json 생성
 *   node scripts/verify-netlify-functions.mjs [manifest 경로]
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const manifestPath = resolve(process.argv[2] ?? '.netlify/functions/manifest.json');
const schedulerSrc = readFileSync(resolve('netlify/lib/worker/scheduler.ts'), 'utf8');
const cron = /export const SCHEDULER_CRON = '([^']+)'/.exec(schedulerSrc)?.[1];
const triggerPath = /export const TRIGGER_PATH = '([^']+)'/.exec(schedulerSrc)?.[1];

let manifest;
try {
  manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
} catch (e) {
  console.error(`manifest 를 읽을 수 없음: ${manifestPath} (${e instanceof Error ? e.message : e})`);
  console.error('먼저 Netlify 빌드(netlify build --offline)를 실행하십시오.');
  process.exit(2);
}

const fns = Object.fromEntries((manifest.functions ?? []).map((f) => [f.name, f]));
const errors = [];
const check = (cond, msg) => { if (!cond) errors.push(msg); };

check(cron && triggerPath, 'scheduler.ts 에서 SCHEDULER_CRON/TRIGGER_PATH 를 찾지 못함');

const sch = fns['collab-scheduler'];
check(sch, 'collab-scheduler 가 manifest 에 없음');
if (sch) {
  check(sch.schedule === cron, `collab-scheduler.schedule = ${JSON.stringify(sch.schedule)} (기대 ${JSON.stringify(cron)}) — 예약 함수로 등록되지 않음`);
  check(!sch.routes || sch.routes.length === 0, 'collab-scheduler 에 공개 경로(routes)가 있음 — 예약 함수는 경로를 두지 않는다');
  check(sch.invocationMode !== 'background', 'collab-scheduler 가 background 로 등록됨');
}

const run = fns['collab-worker-run'];
check(run, 'collab-worker-run 이 manifest 에 없음');
if (run) {
  check(run.invocationMode === 'background', `collab-worker-run.invocationMode = ${run.invocationMode} (기대 background)`);
  check(!run.schedule, 'collab-worker-run 에 schedule 이 있음');
  const routes = run.routes ?? [];
  check(routes.length === 1 && routes[0].literal === triggerPath, `collab-worker-run 경로 = ${JSON.stringify(routes)} (기대 ${triggerPath} 1개)`);
  check(routes.length === 1 && JSON.stringify(routes[0].methods) === '["POST"]', `collab-worker-run 메서드 = ${JSON.stringify(routes[0]?.methods)} (기대 ["POST"])`);
  const rl = run.trafficRules?.action;
  check(rl?.type === 'rate_limit', 'collab-worker-run rate limit 없음');
  check(rl?.config?.rateLimitConfig?.windowLimit === 10 && rl?.config?.rateLimitConfig?.windowSize === 60, `rate limit 값 = ${JSON.stringify(rl?.config?.rateLimitConfig)} (기대 10회/60초)`);
  const keys = (rl?.config?.aggregate?.keys ?? []).map((k) => k.type).sort().join(',');
  check(keys === 'domain,ip', `rate limit 집계 기준 = ${keys} (기대 domain,ip)`);
}

// 개발 협업 자동화: 예약 점검 + 서명된 검수 백그라운드 + 실행기 브리지
const devloopSrc = readFileSync(resolve('netlify/lib/devloop/dispatcher.ts'), 'utf8');
const devCron = /export const DEVLOOP_CRON = '([^']+)'/.exec(devloopSrc)?.[1];
const reviewPath = /export const REVIEW_TRIGGER_PATH = '([^']+)'/.exec(devloopSrc)?.[1];
const dsch = fns['devloop-scheduler'];
check(dsch, 'devloop-scheduler 가 manifest 에 없음');
if (dsch) {
  check(dsch.schedule === devCron, `devloop-scheduler.schedule = ${JSON.stringify(dsch.schedule)} (기대 ${JSON.stringify(devCron)})`);
  check(!dsch.routes || dsch.routes.length === 0, 'devloop-scheduler 에 공개 경로(routes)가 있음');
}
const drv = fns['devloop-review-run'];
check(drv, 'devloop-review-run 이 manifest 에 없음');
if (drv) {
  check(drv.invocationMode === 'background', `devloop-review-run.invocationMode = ${drv.invocationMode} (기대 background)`);
  const routes = drv.routes ?? [];
  check(routes.length === 1 && routes[0].literal === reviewPath && JSON.stringify(routes[0].methods) === '["POST"]',
    `devloop-review-run 경로 = ${JSON.stringify(routes)} (기대 POST ${reviewPath})`);
  check(drv.trafficRules?.action?.type === 'rate_limit', 'devloop-review-run rate limit 없음');
}
const dapi = fns['devloop-api'];
check(dapi, 'devloop-api 가 manifest 에 없음');
if (dapi) {
  const routes = dapi.routes ?? [];
  check(routes.length === 1 && routes[0].literal === '/api/devloop' && JSON.stringify(routes[0].methods) === '["POST"]',
    `devloop-api 경로 = ${JSON.stringify(routes)} (기대 POST /api/devloop)`);
  check(dapi.trafficRules?.action?.type === 'rate_limit', 'devloop-api rate limit 없음');
}

for (const [name, f] of Object.entries(fns)) {
  if (name !== 'collab-scheduler' && name !== 'devloop-scheduler') check(!f.schedule, `${name} 에 의도하지 않은 schedule(${f.schedule})`);
}

const summary = {
  manifest: manifestPath,
  'collab-scheduler': sch ? { schedule: sch.schedule ?? null, routes: sch.routes ?? null, invocationMode: sch.invocationMode } : null,
  'collab-worker-run': run ? { invocationMode: run.invocationMode, routes: run.routes, trafficRules: run.trafficRules } : null,
  'devloop-scheduler': dsch ? { schedule: dsch.schedule ?? null, routes: dsch.routes ?? null } : null,
  'devloop-review-run': drv ? { invocationMode: drv.invocationMode, routes: drv.routes } : null,
  'devloop-api': dapi ? { routes: dapi.routes } : null,
};
console.log(JSON.stringify(summary, null, 2));
if (errors.length) {
  console.error(`\n✗ 함수 manifest 검증 실패 ${errors.length}건`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}
console.log('\n✓ 함수 manifest 검증 통과: 예약 함수 등록 + 백그라운드 워커 경로·메서드·호출 제한');
