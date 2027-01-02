/**
 * AI 이미지 1건의 전체 경로: 실제 DB(예산·작업 번호 원장·꾸러미) + 실제 서버 코드 + 실제 PNG(ffmpeg).
 * 공급사 API·결과 주소·저장소 서버만 가짜다. 실제 생성·유료 호출 없음
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { runImage, type RunDeps } from '../../netlify/lib/production/imageRun';
import { memoryLedger, RunwayAdapter } from '../../netlify/lib/production/runway';
import { fetchResult, type Transport } from '../../netlify/lib/production/runwayResult';
import { e2eEnabled, pgRpc, sql, sqlAsync } from './pgRpc';

vi.mock('../../netlify/lib/production/runway-gate', () => ({ RUNWAY_LIVE_ENABLED: true }));
vi.mock('../../netlify/lib/production/runway-gate.ts', () => ({ RUNWAY_LIVE_ENABLED: true }));
vi.mock('../../netlify/lib/production/runway-result-hosts.ts', () => ({ RUNWAY_RESULT_HOSTS: ['result.test'] }));
vi.mock('node:dns/promises', () => ({ lookup: async () => [{ address: '8.8.8.8', family: 4 }] }));
afterEach(() => vi.unstubAllGlobals());

const U = '00000000-0000-0000-0000-0000000000e1', E = '00000000-0000-0000-0000-0000000000e2', PROMPT = '밝은 치과 로비, 수채화 느낌';
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const as = (s: string) => sql(`select set_config('request.jwt.claim.sub', '${U}', false); set role authenticated; ${s}`).split('\n').slice(1).join('\n').trim();
const png = (size: string) => new Uint8Array(execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', `testsrc=s=${size}`, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'image2pipe', '-c:v', 'png', '-'], { maxBuffer: 1 << 26 }));
let PNG: Uint8Array;

beforeAll(() => {
  if (!e2eEnabled) return;
  PNG = png('1536x1920');
  sql(`create table public.zz_keep as select key, value from public.system_settings;`);
  sql(`insert into auth.users (id, email) values ('${U}', 'o@test.local'), ('${E}', 'e@test.local');
    insert into public.admin_users (user_id, email, role, is_active) values ('${U}', 'o@test.local', 'owner', true), ('${E}', 'e@test.local', 'editor', true) on conflict (user_id) do update set role = excluded.role, is_active = true;
    update public.system_settings set value = value || '{"enabled":true,"emergency_stop":false,"usd_krw_rate":1500,"per_call_max_krw":500,"daily_krw":100000,"monthly_krw":100000}' where key = 'image.cost_guard';
    update public.system_settings set value = value || '{"emergency_stop":false}' where key = 'automation.worker';
    update public.system_settings set value = value || '{"content_generation":true}' where key = 'automation.switches';
    insert into public.image_price_book (provider, model_code, size, quality, currency, price, price_version, source_url, source_checked_on, registered_by)
    select 'runway', 'gpt_image_2_6_flare', '1536x1920', 'high', 'USD', '{"per_image":0.08}', 'e2e', 'https://docs.dev.runwayml.com/guides/pricing/', current_date, '${U}';`);
});

// 같은 DB 를 쓰는 다음 시험이 이 시험의 설정·꾸러미를 보지 않게 한다
afterAll(() => {
  if (!e2eEnabled) return;
  sql(`update public.system_settings s set value = k.value from public.zz_keep k where k.key = s.key and s.value is distinct from k.value; drop table public.zz_keep;
    delete from public.publish_media m using public.image_runs r where m.post_id = r.post_id; delete from public.publish_posts p using public.image_runs r where p.id = r.post_id;`);
});

const brief = () => JSON.parse(as(`select public.studio_create_test('{"title":"새해 로비","deliverable":"ad_image","brand":"b","purpose":"p","channel":"instagram_feed","formats":[{"ratio":"4:5","width":1080,"height":1350}]}');`)).content_id as string;
const version = (c: string) => sql(`select updated_at from public.studio_briefs where content_id = '${c}';`) || null;
const begin = (c: string, o: { user?: string; prompt?: string; ratio?: string; checked?: boolean | null; version?: string } = {}) => pgRpc.call<{ id: string; error?: string }>('svc_imgrun_begin', { p_content: c, p_user: o.user ?? U, p_prompt: o.prompt ?? PROMPT, p_ratio: o.ratio ?? '1536:1920', p_no_patient: o.checked === undefined ? true : o.checked, p_brief_version: o.version ?? version(c) });
const row = (id: string) => JSON.parse(sql(`select to_jsonb(r) from public.image_runs r where id = '${id}';`));
const cost = (id: string) => sql(`select status || ':' || coalesce(actual_krw::int, 0) from public.image_cost_reservations where request_key = 'imgrun:${id}';`);

/** 가짜 공급사·결과 서버·저장소. 요청 횟수를 센다 */
function world() {
  const w = { posts: 0, gets: 0, downloads: 0, body: null as Record<string, unknown> | null, task: randomUUID(), states: ['RUNNING', 'SUCCEEDED'], lost: false, http: [] as number[], image: PNG, files: new Map<string, Buffer>(), storeDown: false, corrupt: false };
  vi.stubGlobal('fetch', async (u: string, i: RequestInit) => {
    if (i.method === 'POST') {
      w.posts++; w.body = JSON.parse(i.body as string);
      if (w.lost) throw new TypeError('socket');
      return Response.json({ id: w.task });
    }
    w.gets++;
    expect(u).toBe(`https://api.dev.runwayml.com/v1/tasks/${w.task}`);
    const status = w.states.length > 1 ? w.states.shift() : w.states[0];
    return Response.json({ id: w.task, status, output: status === 'SUCCEEDED' ? ['https://result.test/a.png?sig=1'] : undefined });
  });
  const transport: Transport = async () => {
    w.downloads++;
    const status = w.http.shift() ?? 200;
    if (status === 0) throw new Error('network');
    return { status, header: (n) => (n === 'content-type' ? 'image/png' : ''), body: (async function* () { yield w.image; })(), cancel: () => undefined };
  };
  const storage = (async (u: string, i: RequestInit) => {
    const [, bucket, path] = /object\/(?:authenticated\/)?([a-z-]+)\/(.+)$/.exec(u)!, key = `${bucket}/${path}`;
    if (w.storeDown) return new Response(null, { status: 503 });
    if (i.method !== 'POST') return w.files.has(key) ? new Response(new Uint8Array(w.files.get(key)!)) : new Response(null, { status: 404 });
    if (w.files.has(key)) return new Response(null, { status: 409 });
    const b = Buffer.from(i.body as Uint8Array), mime = (i.headers as Record<string, string>)['content-type'];
    if (w.corrupt) b[b.length - 1] ^= 1;
    w.files.set(key, b);
    sql(`insert into storage.objects (bucket_id, name, metadata) values ('${bucket}', '${path}', '${JSON.stringify({ size: b.length, mimetype: mime, eTag: `"${sha(b)}"` })}');`);
    return Response.json({});
  }) as unknown as typeof fetch;
  // 실행할 때마다 새 어댑터: 컨테이너가 바뀌어 메모리가 사라진 경우와 같다
  const deps = (over: Partial<RunDeps> = {}): RunDeps => ({ rpc: pgRpc, store: { fetchFn: storage, supabaseUrl: 'https://sb.test', serviceKey: 'k' }, provider: new RunwayAdapter({ apiKey: 'fake', ledger: memoryLedger() }), pause: async () => undefined, fetchImage: (url) => fetchResult(url, 30_000, transport), ...over });
  return { w, deps };
}

it.skipIf(!e2eEnabled)('의뢰 → 예약 → 요청 1회 → 번호 등록 → 확인 → 검증 → 비공개 저장 → 같은 해시의 발행 꾸러미(편집 중)', async () => {
  const c = brief(), { w, deps } = world(), { id } = await begin(c);
  expect(await runImage(id, deps())).toBe('done');
  expect([w.posts, w.gets, w.downloads, cost(id)]).toEqual([1, 2, 1, 'committed:120']);
  expect(w.body).toEqual({ model: 'gpt_image_2_6_flare', promptText: PROMPT, ratio: '1536:1920', quality: 'high', outputCount: 1, outputFormat: 'png' });
  const r = row(id), jpg = w.files.get(`publish-media/${r.post_id}/${r.file_id}.jpg`)!;
  expect(w.files.get(`generated-media/${id}.png`)!.equals(Buffer.from(PNG))).toBe(true);
  expect([r.status, r.source_sha256, r.media_sha256]).toEqual(['done', sha(PNG), sha(jpg)]);
  expect(sql(`select p.status || p.kind || m.id || m.check_status || m.sha256 || m.width || 'x' || m.height from public.publish_posts p join public.publish_media m on m.post_id = p.id where p.id = '${r.post_id}';`))
    .toBe(`draftimage${r.media_id}verified${sha(jpg)}1536x1920`);
  expect(sql(`select provider_task_id from private.image_generation_jobs j join public.image_cost_reservations c on c.id = j.reservation_id where c.request_key = 'imgrun:${id}';`)).toBe(w.task);
  // 다시 불러도 그대로다
  expect(await runImage(id, deps())).toBe('done');
  expect([w.posts, sql(`select count(*) from public.publish_posts where id = '${r.post_id}';`)]).toEqual([1, '1']);
  // 확정은 여전히 사람이 환자 정보 없음을 확인해야 된다
  expect(() => as(`select public.publish_confirm('${r.post_id}', false);`)).toThrow(/patient check/);
  as(`select public.publish_confirm('${r.post_id}', true);`);
  if (process.env.W2_SHOT) (await import('node:fs')).writeFileSync(`${process.env.W2_SHOT}-gen.jpg`, jpg);
});

it.skipIf(!e2eEnabled)('응답을 잃으면 끝내고, 다시 실행하거나 새로 시작해도 공급사에 다시 요청하지 않는다', async () => {
  const c = brief(), { w, deps } = world(), { id } = await begin(c);
  w.lost = true;
  expect(await runImage(id, deps())).toBe('failed NETWORK_ERROR');
  expect(await runImage(id, deps())).toBe('failed NETWORK_ERROR');
  w.lost = false;
  const next = await begin(c);
  expect(await runImage(next.id, deps())).toBe('failed BILLING_UNCERTAIN');
  expect([w.posts, cost(id)]).toEqual([1, 'uncertain:0']);
});

it.skipIf(!e2eEnabled)('도중에 끊기면 같은 작업 번호로 이어서 끝낸다', async () => {
  const { w, deps } = world(), { id } = await begin(brief());
  // 번호 등록 직후 서버가 꺼짐
  const dies = { call: async (fn: string, a: Record<string, unknown>) => { if (fn === 'svc_imgrun_job') throw new Error('killed'); return pgRpc.call(fn, a); } } as unknown as typeof pgRpc;
  await expect(runImage(id, deps({ rpc: dies }))).rejects.toThrow('killed');
  // 내려받기 실패 → 저장소 장애 → 저장된 파일이 다름 → 정상. 비용은 처음 한 번만 확정된다
  w.http = [0];
  expect(await runImage(id, deps())).toBe('waiting NETWORK_ERROR');
  expect(cost(id)).toBe('committed:120');
  w.storeDown = true;
  expect(await runImage(id, deps())).toBe('waiting STORE_FAILED');
  Object.assign(w, { storeDown: false, corrupt: true });
  expect(await runImage(id, deps())).toBe('waiting STORE_FAILED');
  expect(sql(`select count(*) from public.publish_posts where id = '${row(id).post_id}';`)).toBe('0');
  w.files.clear(); w.corrupt = false;
  sql(`delete from storage.objects where bucket_id = 'generated-media' and name = '${id}.png';`);
  expect(await runImage(id, deps())).toBe('done');
  expect([w.posts, cost(id)]).toEqual([1, 'committed:120']);
});

it.skipIf(!e2eEnabled)('번호 등록 응답만 잃은 경우에도 원장에 있으면 이어서 끝낸다', async () => {
  const { w, deps } = world(), { id } = await begin(brief());
  const lossy = { call: async (fn: string, a: Record<string, unknown>) => { const r = await pgRpc.call(fn, a); if (fn === 'svc_imgjob_register') throw new Error('timeout'); return r; } } as unknown as typeof pgRpc;
  expect(await runImage(id, deps({ rpc: lossy }))).toBe('done');
  expect([w.posts, cost(id)]).toEqual([1, 'committed:120']);
});

it.skipIf(!e2eEnabled)('요청 직후 끊겨 번호가 없으면 기다렸다가 결과 모름으로 끝낸다', async () => {
  const { w, deps } = world(), { id } = await begin(brief());
  const dies = { call: async (fn: string, a: Record<string, unknown>) => { if (/register|settle|run_job/.test(fn)) throw new Error('killed'); return pgRpc.call(fn, a); } } as unknown as typeof pgRpc;
  await expect(runImage(id, deps({ rpc: dies }))).rejects.toThrow('killed');
  expect(await runImage(id, deps())).toBe('waiting');
  sql(`update public.image_runs set updated_at = now() - interval '12 minutes' where id = '${id}';`);
  expect(await runImage(id, deps())).toBe('failed SUBMIT_UNKNOWN');
  expect(w.posts).toBe(1);
});

it.skipIf(!e2eEnabled)('동시에 두 번 실행돼도 요청·비용·꾸러미는 하나다', async () => {
  const { w, deps } = world(), { id } = await begin(brief());
  const out = await Promise.all([runImage(id, deps()), runImage(id, deps())]);
  expect(out).toContain('done');
  expect(await runImage(id, deps())).toBe('done');
  expect([w.posts, cost(id), sql(`select count(*) from public.publish_media where post_id = '${row(id).post_id}';`)]).toEqual([1, 'committed:120', '1']);
});

it.skipIf(!e2eEnabled)('결과 만료·규격 다름·공급사 실패는 다시 요청하지 않고 끝낸다', async () => {
  for (const [set, code, paid] of [[{ http: [403] }, 'RESULT_HTTP_403', 'committed:120'], [{ image: png('64x80') }, 'SIZE_MISMATCH', 'committed:120'], [{ states: ['FAILED'] }, 'PROVIDER_FAILED', 'uncertain:0']] as const) {
    const { w, deps } = world(), { id } = await begin(brief());
    Object.assign(w, set);
    expect(await runImage(id, deps())).toBe(`failed ${code}`);
    expect(await runImage(id, deps())).toBe(`failed ${code}`);
    expect([w.posts, cost(id), w.files.size]).toEqual([1, paid, 0]);
  }
});

it.skipIf(!e2eEnabled)('시작 거부: 권한·스위치·의뢰·환자를 가리키는 말. 공급사 요청 0회', async () => {
  const c = brief(), { w, deps } = world();
  await expect(begin(c, { user: E })).rejects.toThrow();
  expect((await begin(randomUUID())).error).toBe('BRIEF_NOT_FOUND');
  for (const p of ['환자 얼굴 사진', '치료 전후 비교', 'before and after teeth', 'dental X-ray', '문의 010-0000-0000']) expect((await begin(c, { prompt: p })).error, p).toBe('PATIENT_RISK');
  expect((await begin(c, { ratio: '1:1' })).error).toBe('INVALID_INPUT');
  const { id } = await begin(c);
  expect((await begin(c)).error).toBe('IN_PROGRESS');
  sql(`update public.system_settings set value = value || '{"content_generation":false}' where key = 'automation.switches';`);
  expect((await begin(c)).error).toBe('SWITCH_OFF');
  expect(await runImage(id, deps())).toBe('failed SWITCH_OFF');
  sql(`update public.system_settings set value = value || '{"content_generation":true}' where key = 'automation.switches';`);
  // 단어 검사로 잡을 수 없는 글도, 관리자가 환자 정보 없음을 확인하지 않으면 나가지 않는다
  const named = '김하늘 님이 임플란트를 마치고 웃는 모습';
  for (const checked of [false, null]) expect((await begin(c, { prompt: named, checked })).error).toBe('PATIENT_CHECK_REQUIRED');
  // 확인한 뒤 의뢰가 바뀌면: 시작 전에도, 시작 요청과 실행 사이에도 보내지 않는다
  const seen = version(c)!, edit = () => sql(`update public.studio_briefs set purpose = purpose || '.' where content_id = '${c}';`);
  edit();
  expect((await begin(c, { version: seen })).error).toBe('BRIEF_CHANGED');
  const stale = await begin(c);
  edit();
  expect(await runImage(stale.id, deps())).toBe('failed BRIEF_CHANGED');
  expect(cost(stale.id)).toBe('');
  // 예산이 막으면 요청하지 않는다
  sql(`update public.system_settings set value = value || '{"per_call_max_krw":50}' where key = 'image.cost_guard';`);
  const low = await begin(c);
  expect(await runImage(low.id, deps())).toBe('failed PER_CALL_LIMIT');
  sql(`update public.system_settings set value = value || '{"per_call_max_krw":500}' where key = 'image.cost_guard';`);
  expect(w.posts).toBe(0);
});

const SWITCH = (on: boolean) => `update public.system_settings set value = value || '{"content_generation":${on}}' where key = 'automation.switches';`;
it.skipIf(!e2eEnabled)('예산 예약이나 단가 확인 중에 허가가 바뀌면 보내지 않고 예약을 푼다', async () => {
  const cases: [string, (c: string) => string, string][] = [
    ['BRIEF_CHANGED', (c) => `update public.studio_briefs set purpose = purpose || '.' where content_id = '${c}';`, ''],
    ['BRIEF_CHANGED', (c) => `update public.studio_briefs set stage = 'cancelled' where content_id = '${c}';`, ''],
    ['SWITCH_OFF', () => SWITCH(false), SWITCH(true)],
    ['USER_NOT_ALLOWED', () => `update public.admin_users set is_active = false where user_id = '${U}';`, `update public.admin_users set is_active = true where user_id = '${U}';`],
    ['USER_NOT_ALLOWED', () => `update public.admin_users set role = 'editor' where user_id = '${U}';`, `update public.admin_users set role = 'owner' where user_id = '${U}';`],
  ];
  // 마지막 owner 보호 규칙에 걸리지 않게 owner 를 한 명 더 둔다
  sql(`insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000e3', 'o2@test.local'); insert into public.admin_users (user_id, email, role, is_active) values ('00000000-0000-0000-0000-0000000000e3', 'o2@test.local', 'owner', true) on conflict (user_id) do update set role = 'owner', is_active = true;`);
  for (const after of ['svc_image_reserve', 'svc_image_reservation_price_proof']) for (const [code, change, undo] of cases) {
    const c = brief(), { w, deps } = world(), { id } = await begin(c);
    let hit = 0;
    const rpc = { call: async (fn: string, a: Record<string, unknown>) => { const r = await pgRpc.call(fn, a); if (fn === after && !hit++) sql(change(c)); return r; } } as unknown as typeof pgRpc;
    const out = await runImage(id, deps({ rpc })).finally(() => undo && sql(undo));
    expect([after, out, hit, w.posts, cost(id)]).toEqual([after, `failed ${code}`, 1, 0, 'released:0']);
    expect([await runImage(id, deps()), w.posts]).toEqual([`failed ${code}`, 0]);
  }
});

it.skipIf(!e2eEnabled)('저장 중인 의뢰 수정이 있으면 끝날 때까지 기다렸다가 바뀐 내용으로 판단한다', async () => {
  const c = brief(), { w, deps } = world(), { id } = await begin(c);
  let edit: Promise<string> | null = null;
  const rpc = { call: async (fn: string, a: Record<string, unknown>) => {
    if (fn === 'svc_imgrun_dispatch') {
      edit = sqlAsync(`begin; update public.studio_briefs set purpose = purpose || '.' where content_id = '${c}'; select pg_sleep(1.5); commit;`);
      for (let i = 0; i < 50 && sql(`select count(*) from pg_stat_activity where datname = current_database() and wait_event = 'PgSleep';`) === '0'; i++) await new Promise((r) => setTimeout(r, 20));
      expect(version(c)).toBe(sql(`select brief_version from public.image_runs where id = '${id}';`)); // 아직 저장 전
    }
    return pgRpc.call(fn, a);
  } } as unknown as typeof pgRpc;
  expect(await runImage(id, deps({ rpc }))).toBe('failed BRIEF_CHANGED');
  await edit;
  expect([w.posts, cost(id)]).toEqual([0, 'released:0']);
});

it.skipIf(!e2eEnabled)('권한: 화면은 읽기만, 서버 함수는 서비스 키만. 비용 확정이나 저장 파일 없이는 꾸러미를 만들 수 없다', async () => {
  expect(sql(`select has_table_privilege('anon', 'public.image_runs', 'select')::text || has_table_privilege('authenticated', 'public.image_runs', 'insert,update,delete') || has_table_privilege('service_role', 'public.image_runs', 'select,insert,update,delete')
    || (select relrowsecurity from pg_class where oid = 'public.image_runs'::regclass) || (select string_agg(distinct g, ',') from pg_proc, unnest('{public,anon,authenticated,service_role}'::text[]) g where proname like 'svc\\_imgrun%' and has_function_privilege(g, oid, 'execute'));`))
    .toBe('falsefalsefalsetrueservice_role');
  const { id } = await begin(brief()), file = { sha256: 'a'.repeat(64), size: 1, width: 1536, height: 1920 };
  await expect(pgRpc.call('svc_imgrun_done', { p_id: id, p_source: file, p_media: file })).rejects.toThrow(/not running/);
  await pgRpc.call('svc_imgrun_take', { p_id: id });
  await expect(pgRpc.call('svc_imgrun_done', { p_id: id, p_source: file, p_media: file })).rejects.toThrow(/not settled/);
});
