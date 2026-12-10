/**
 * Phase 3-A Content Studio E2E (로컬 PostgreSQL): 화면 즉시 검사(lintDoc) = 서버 검사(private.studio_lint) 일치,
 * 렌더러 출력 문서로 의뢰→제작(모의 포함)→검수→수정→재검수→승인 전체 흐름, 2-B 워커가 제작 작업을 소비하지 않음.
 * 네트워크·유료 호출·운영 DB 접속 없음. 실행: ./scripts/test-worker-e2e.sh
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { RATIO_PRESETS } from '../../src/lib/studio/formats';
import { lintDoc } from '../../src/lib/studio/lint';
import { newDoc, renderPage } from '../../src/lib/studio/render';
import type { LayoutDoc, StudioAsset, StudioBrief, StudioDetail } from '../../src/lib/studio/types';
import { e2eEnabled, sql } from './pgRpc';

const OWNER = '00000000-0000-0000-0000-0000000000d1';
const EDITOR = '00000000-0000-0000-0000-0000000000d2';
const lit = (v: unknown) => {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  if (s.includes('$s$')) throw new Error('unsafe');
  return `$s$${s}$s$`;
};
const asUser = (uid: string, q: string) =>
  sql(`set role authenticated; select set_config('request.jwt.claim.sub', '${uid}', false); ${q}`).split('\n').pop()!;
const json = <T>(s: string) => JSON.parse(s) as T;

const BRIEF = {
  title: 'E2E 스케일링 광고', deliverable: 'ad_image', brand: '화이트이치과', branch: '본점', purpose: '예약 유도',
  channel: 'instagram_feed', formats: [RATIO_PRESETS['1:1'], RATIO_PRESETS['4:3']], required_copy: ['화이트이치과'],
  price_terms: ['스케일링 19,000원', '1인 1회, 12월 31일까지'], prohibitions: ['파격'], delivery_formats: ['png'],
};

function makeDoc(texts: Record<string, string>, over: Partial<LayoutDoc> = {}, page: Partial<LayoutDoc['pages'][number]> = {}): LayoutDoc {
  const d = newDoc(RATIO_PRESETS['1:1'], 1, '화이트이치과');
  d.pages[0] = { ...d.pages[0], texts, ...page };
  return { ...d, ...over };
}

describe.skipIf(!e2eEnabled)('Content Studio E2E', () => {
  let contentId = '';
  let brief: StudioBrief;
  const detail = () => json<StudioDetail>(asUser(OWNER, `select public.studio_get('${contentId}')::text;`));

  beforeAll(() => {
    sql(`insert into auth.users (id, email) values ('${OWNER}', 'o@e2e'), ('${EDITOR}', 'e@e2e') on conflict do nothing;
         insert into public.admin_users (user_id, email, role, is_active) values ('${OWNER}', 'o@e2e', 'owner', true), ('${EDITOR}', 'e@e2e', 'editor', true) on conflict do nothing;
         update public.ai_agents set is_enabled = true where code in ('gpt-main', 'claude-main');
         -- 다른 E2E 가 켜 둔 신원 강제를 이 파일에서만 끈다(운영 값 false 와 같은 조건, 로컬 DB 전용)
         update public.system_settings set value = jsonb_set(value, '{require_verified_identity}', 'false') where key = 'automation.agent_api';`);
    contentId = json<{ content_id: string }>(asUser(EDITOR, `select public.studio_create(${lit(BRIEF)}::jsonb)::text;`)).content_id;
    for (const [to, plan, concept] of [['plan', null, null], ['copy_concept', { summary: 's' }, null], ['production', null, { copy: ['c'] }]] as const) {
      if (plan || concept) asUser(EDITOR, `select public.studio_update_plan('${contentId}', ${plan ? `${lit(plan)}::jsonb` : 'null'}, ${concept ? `${lit(concept)}::jsonb` : 'null'})::text;`);
      asUser(EDITOR, `select public.studio_set_stage('${contentId}', '${to}')::text;`);
    }
    brief = detail().brief;
  });

  const cases: Array<[string, LayoutDoc]> = [
    ['정상', makeDoc({ headline: '연말 잇몸 관리', price: '스케일링 19,000원', conditions: '1인 1회, 12월 31일까지', cta: '화이트이치과 예약' })],
    ['가격 쉼표 누락', makeDoc({ headline: '화이트이치과', price: '스케일링 19000원', conditions: '1인 1회, 12월 31일까지' })],
    ['금지 표현', makeDoc({ headline: '화이트이치과 완치 보장 파격', price: '스케일링 19,000원', conditions: '1인 1회, 12월 31일까지' })],
    ['규격 불일치', makeDoc({ headline: '화이트이치과', price: '스케일링 19,000원', conditions: '1인 1회, 12월 31일까지' }, { format: { ratio: '9:16', width: 1080, height: 1920 } })],
    ['영문 대소문자', makeDoc({ headline: '화이트이치과 BEST', body: 'Before After 비포 애프터', price: '스케일링 19,000원', conditions: '1인 1회, 12월 31일까지' })],
    ['제목 길이 경고', makeDoc({ headline: `화이트이치과 ${'가'.repeat(45)}`, price: '스케일링 19,000원', conditions: '1인 1회, 12월 31일까지' })],
  ];

  it.each(cases)('화면 검사 = 서버 검사: %s', (_name, doc) => {
    const server = json<{ ok: boolean; issues: { code: string; severity: string; detail?: unknown }[] }>(
      sql(`select private.studio_lint('${contentId}', ${lit(doc)}::jsonb)::text;`),
    );
    const client = lintDoc(doc, brief, []);
    expect(client.ok).toBe(server.ok);
    const norm = (xs: { code: string; severity: string; detail?: unknown }[]) =>
      xs.map((i) => `${i.code}:${i.severity}:${typeof i.detail === 'string' ? i.detail : ''}`).sort();
    expect(norm(client.issues)).toEqual(norm(server.issues));
  });

  it('렌더러 출력과 같은 문서로 전체 흐름: 모의 차단 → 수정 → 교차 검수 → 승인·잠금·매니페스트 → 발행 준비 → 철회, 워커 비대상', () => {
    // 모의 배경 버전 → 검수 단계 → 게이트 MOCK_OUTPUT
    const mock = json<{ asset_id: string }>(asUser(EDITOR, `select public.studio_add_mock_background('${contentId}', 'clean clinic, no text', 3)::text;`));
    const good = cases[0][1];
    const withMock = { ...good, pages: [{ ...good.pages[0], background: { asset_id: mock.asset_id } }] };
    const assets = detail().assets as StudioAsset[];
    expect(renderPage(withMock, 0, { url: () => null, isMock: (id) => id === mock.asset_id }).svg).toContain('MOCK · 실제 산출물 아님');
    expect(lintDoc(withMock, brief, assets).has_mock).toBe(true);
    asUser(EDITOR, `select public.studio_save_version('${contentId}', ${lit(withMock)}::jsonb, '모의 배경')::text;`);
    asUser(EDITOR, `select public.studio_set_stage('${contentId}', 'review')::text;`);
    expect(detail().gate?.reasons).toEqual(expect.arrayContaining(['MOCK_OUTPUT', 'LINT_BLOCKED']));
    expect(() => asUser(OWNER, `select public.studio_decide('${detail().content.current_version_id}', 'approve')::text;`)).toThrow();

    // 수정 요청 → 에이전트(claude-main)가 정상본 저장 → 재검수
    asUser(OWNER, `select public.studio_decide('${detail().content.current_version_id}', 'changes', '모의 배경 제거')::text;`);
    sql(`select public.agent_studio_save_version('claude-main', '${contentId}', ${lit(good)}::jsonb, '모의 제거', 'A안')::text;`);
    asUser(EDITOR, `select public.studio_set_stage('${contentId}', 'review')::text;`);
    const v = detail().content.current_version_id!;
    const scores = { korean_text: 95, typography_layout: 90, brand_consistency: 92, format_spec: 100, anatomy_photo: 90, medical_ad_compliance: 95, channel_fit: 90, price_terms_match: 100, final_visual: 90 };
    expect(() => sql(`select public.agent_studio_submit_review('claude-main', '${v}', ${lit(scores)}::jsonb, 94, true)::text;`)).toThrow(/self review/);
    sql(`select public.agent_studio_submit_review('gpt-main', '${v}', ${lit(scores)}::jsonb, 94, true)::text;`);
    expect(detail().gate?.ok).toBe(false);
    // 핵심 항목 미달 합격은 서버가 거부, 총점은 서버 계산(93.6)
    expect(() => asUser(EDITOR, `select public.studio_submit_review('${v}', ${lit({ ...scores, price_terms_match: 50 })}::jsonb, null, true)::text;`)).toThrow(/contradictory pass/);
    expect(detail().gate?.reasons).toContain('HUMAN_VISUAL_REVIEW_REQUIRED');
    asUser(EDITOR, `select public.studio_submit_review('${v}', ${lit(scores)}::jsonb, null, true, '[]'::jsonb, '최종 시각 검수')::text;`);
    expect(detail().gate?.ok).toBe(true);
    expect(detail().reviews.filter((r) => r.version_id === v).every((r) => Number(r.total_score) === 93.6)).toBe(true);
    asUser(OWNER, `select public.studio_decide('${v}', 'approve', '승인', 5)::text;`);
    const d = detail();
    expect(d.brief.stage).toBe('approved');
    expect(d.versions.find((x) => x.id === v)?.locked_at).not.toBeNull();
    expect(asUser(OWNER, `select public.studio_is_publishable('${contentId}')::text;`)).toBe('true');
    expect(d.manifests).toHaveLength(1);
    expect(d.publish_check?.ok).toBe(true);

    // 발행 준비(데이터만) → 승인 철회 시 발행 불가·준비 취소
    const plan = json<{ plan_id: string; warnings: string[] }>(asUser(EDITOR,
      `select public.studio_save_publish_plan('${contentId}', ${lit({ channel: 'threads', caption: '연말 잇몸 관리', hashtags: ['#스케일링'] })}::jsonb)::text;`));
    expect(plan.warnings).toEqual([]);
    asUser(OWNER, `select public.studio_withdraw('${contentId}', '가격 변경')::text;`);
    const w = detail();
    expect(w.brief.stage).toBe('withdrawn');
    expect(w.publish_check?.ok).toBe(false);
    expect(w.publish_check?.reasons).toContain('MANIFEST_REVOKED');
    expect(w.publish_plans?.[0].status).toBe('cancelled');
    expect(asUser(OWNER, `select public.studio_is_publishable('${contentId}')::text;`)).toBe('false');
    expect(w.events.map((e) => e.to_stage)).toEqual(['brief', 'plan', 'copy_concept', 'production', 'review', 'revision', 'review', 'approved', 'withdrawn']);

    // 연결된 공동 작업실 작업은 content_studio 유형·미배정 → 2-B/2-C 텍스트 워커 비대상
    const t = json<{ task_type: string; assigned: string | null; ok: boolean }>(sql(
      `select json_build_object('task_type', t.task_type, 'assigned', t.assigned_agent_id, 'ok', private.auto_worker_task_type_ok(t.task_type))::text
         from public.work_tasks t where t.id = '${d.brief.task_id}';`));
    expect(t).toEqual({ task_type: 'content_studio', assigned: null, ok: false });
  });
});
