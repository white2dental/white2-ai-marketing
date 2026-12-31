import { requireSupabase } from '../lib/supabase';
import type { LayoutDoc, PublishCheck, ReviewCriterion, StudioDetail, StudioListRow } from '../lib/studio/types';
import { gateReasonLabel } from '../lib/studio/lint';
import { DataError, toDataError } from './errors';

/**
 * Content Studio — 관리자 화면 전용 RPC(studio_*) + 비공개 저장소(content-studio).
 * 모든 쓰기는 DB 함수 안에서 역할 검사·감사 로그·승인 게이트를 거친다. 테이블 직접 쓰기 권한은 없다.
 */
const BUCKET = 'content-studio';
export const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
export const ALLOWED_MIME = ['image/png', 'image/jpeg', 'image/webp'] as const;

function studioError(err: unknown): DataError {
  const msg = (err as { message?: string })?.message ?? '';
  const m = /approval blocked: (\[.*\])/.exec(msg);
  if (m) {
    try {
      const reasons = JSON.parse(m[1]) as string[];
      return new DataError('invalid', `승인할 수 없습니다: ${reasons.map(gateReasonLabel).join(', ')}`);
    } catch {
      /* 아래 기본 처리 */
    }
  }
  if (msg.includes('self review')) return new DataError('invalid', '작성자는 자기 결과물을 검수할 수 없습니다.');
  if (msg.includes('already reviewed')) return new DataError('invalid', '이미 이 버전을 검수했습니다.');
  if (msg.includes('is locked')) return new DataError('invalid', '승인·잠금된 대상은 수정할 수 없습니다.');
  if (msg.includes('stage transition')) return new DataError('invalid', '현재 단계에서 이동할 수 없는 단계입니다.');
  const contra = /contradictory pass: ([^\s"]+)/.exec(msg);
  if (contra) return new DataError('invalid', `합격 판정과 점수가 맞지 않습니다: ${contra[1].split(',').map(gateReasonLabel).join(', ')}`);
  if (msg.includes('does not match criteria average')) return new DataError('invalid', '총점은 9개 항목 평균이어야 합니다.');
  if (msg.includes('decision only for the current version')) return new DataError('invalid', '현재 버전에 대해서만 결정할 수 있습니다.');
  const np = /not publishable: (\[.*\])/.exec(msg);
  if (np) {
    try {
      return new DataError('invalid', `발행 준비 불가: ${(JSON.parse(np[1]) as string[]).map(gateReasonLabel).join(', ')}`);
    } catch {
      /* 기본 처리 */
    }
  }
  if (msg.includes('blocked phrase in caption')) return new DataError('invalid', `게시 문구에 금지 표현이 있습니다: ${msg.split(':').pop()?.trim() ?? ''}`);
  return toDataError(err);
}

async function rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await requireSupabase().rpc(fn, args);
  if (error) throw studioError(error);
  return data as T;
}

export interface NewBrief {
  title: string;
  deliverable: 'ad_image' | 'card_news';
  brand: string;
  branch: string;
  purpose: string;
  channel: string;
  formats: { ratio: string; width: number; height: number }[];
  page_count: number;
  audience: string;
  required_copy: string[];
  price_terms: string[];
  reference_notes: string;
  tone: string;
  prohibitions: string[];
  delivery_formats: string[];
}

export const listStudio = () => rpc<StudioListRow[]>('studio_list', { p_limit: 200 });
export const getStudio = (contentId: string) => rpc<StudioDetail>('studio_get', { p_content_id: contentId });
export const createStudio = (b: NewBrief, test = false) =>
  rpc<{ content_id: string; task_id: string }>(test ? 'studio_create_test' : 'studio_create', { p_brief: b });
export const updatePlan = (contentId: string, plan: Record<string, unknown> | null, concept: Record<string, unknown> | null) =>
  rpc<{ ok: boolean }>('studio_update_plan', { p_content_id: contentId, p_plan: plan, p_concept: concept });
export const setStage = (contentId: string, to: string, note: string | null) =>
  rpc<{ stage: string }>('studio_set_stage', { p_content_id: contentId, p_to: to, p_note: note });
export const saveVersion = (contentId: string, body: LayoutDoc, note: string | null, variant: string | null) =>
  rpc<{ version_id: string; version_no: number }>('studio_save_version', { p_content_id: contentId, p_body: body, p_note: note, p_variant: variant });
export const restoreVersion = (versionId: string, note: string | null) =>
  rpc<{ version_id: string; version_no: number }>('studio_restore_version', { p_version_id: versionId, p_note: note });
/** 총점은 서버가 9개 항목 평균으로 계산한다(보내지 않음). 치명 결함은 severity 'fatal' 로 표시 */
export const submitReview = (versionId: string, scores: Record<ReviewCriterion, number>, passed: boolean, issues: string[], fatal: string[], comment: string) =>
  rpc('studio_submit_review', {
    p_version_id: versionId,
    p_scores: scores,
    p_total: null,
    p_passed: passed,
    p_issues: [...issues.map((detail) => ({ detail, severity: 'warn' })), ...fatal.map((detail) => ({ detail, severity: 'fatal' }))],
    p_comment: comment || null,
  });
export const decide = (versionId: string, decision: 'approve' | 'changes' | 'reject', comment: string, rating: number | null) =>
  rpc('studio_decide', { p_version_id: versionId, p_decision: decision, p_comment: comment || null, p_rating: rating });
export const withdrawApproval = (contentId: string, reason: string) =>
  rpc<{ stage: string; cancelled_plans: number }>('studio_withdraw', { p_content_id: contentId, p_reason: reason });
export const publishCheck = (contentId: string) => rpc<PublishCheck>('studio_publish_check', { p_content_id: contentId });
export interface PublishPlanInput {
  channel: string;
  account_ref: string;
  language: string;
  caption: string;
  hashtags: string[];
  link_url: string;
  cta: string;
  page_order: number[];
  scheduled_at: string | null;
}
export const savePublishPlan = (contentId: string, plan: PublishPlanInput) =>
  rpc<{ plan_id: string; warnings: string[] }>('studio_save_publish_plan', { p_content_id: contentId, p_plan: plan });
export const cancelPublishPlan = (planId: string) => rpc('studio_cancel_publish_plan', { p_plan_id: planId });

/** 서버 SHA-256·실제 형식 검증(Netlify 함수, 서비스 키는 서버에만). 승인 게이트는 server_verified 자산만 통과 */
export async function verifyAssetOnServer(assetId: string): Promise<{ sha256_source: string }> {
  const sb = requireSupabase();
  const { data } = await sb.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new DataError('forbidden', '로그인이 필요합니다.');
  let res: Response;
  try {
    res = await fetch('/api/studio-asset-verify', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ asset_id: assetId }),
    });
  } catch {
    throw new DataError('network', '서버 검증 함수에 연결할 수 없습니다(미배포 환경일 수 있음).');
  }
  const body = (await res.json().catch(() => null)) as { ok?: boolean; error?: string; sha256_source?: string } | null;
  if (!res.ok || !body?.ok) throw new DataError('invalid', `서버 검증 실패: ${body?.error ?? res.status}`);
  return { sha256_source: body.sha256_source ?? 'unknown' };
}

export async function fetchPlanLinks(contentId: string) {
  const sb = requireSupabase();
  const [p, m] = await Promise.all([
    sb.from('studio_publish_plans').select('id, manifest_id, snapshot').eq('content_id', contentId),
    sb.from('studio_release_manifests').select('id, manifest').eq('content_id', contentId),
  ]);
  if (!p.data || !m.data) throw new DataError('forbidden', '발행 준비 조회 실패');
  return Object.fromEntries(p.data.map((r) => [r.id, { ...r, assets: m.data.find((x) => x.id === r.manifest_id)?.manifest?.assets }]));
}

export async function downloadAsset(path: string) {
  const { data } = await requireSupabase().storage.from(BUCKET).download(path);
  if (!data) throw new DataError('forbidden', '파일 조회 실패');
  return data;
}

export const addMockBackground = (contentId: string, prompt: string, seed: number) =>
  rpc<{ asset_id: string }>('studio_add_mock_background', { p_content_id: contentId, p_prompt: prompt, p_seed: seed });

export interface UploadInput {
  contentId: string;
  file: File;
  role: string;
  sensitivity: string;
  consentRef: string;
  width: number;
  height: number;
  sha256: string;
}

/** 업로드 전 검사(서버·저장소에서도 다시 검사) */
export function checkUpload(file: File): string | null {
  if (!(ALLOWED_MIME as readonly string[]).includes(file.type)) return 'PNG·JPG·WEBP 이미지만 올릴 수 있습니다.';
  if (file.size <= 0 || file.size > MAX_UPLOAD_BYTES) return '파일 크기는 15MB 이하여야 합니다.';
  return null;
}

export async function uploadAsset(u: UploadInput) {
  const problem = checkUpload(u.file);
  if (problem) throw new DataError('invalid', problem);
  const ext = u.file.type === 'image/png' ? 'png' : u.file.type === 'image/webp' ? 'webp' : 'jpg';
  const path = `${u.contentId}/${crypto.randomUUID()}.${ext}`;
  const sb = requireSupabase();
  const { error } = await sb.storage.from(BUCKET).upload(path, u.file, { contentType: u.file.type, upsert: false });
  if (error) throw new DataError('forbidden', `업로드 실패: ${error.message}`);
  return rpc<{ asset_id: string }>('studio_register_asset', {
    p_content_id: u.contentId,
    p_storage_path: path,
    p_mime: u.file.type,
    p_size: u.file.size,
    p_width: u.width,
    p_height: u.height,
    p_role: u.role,
    p_locked: false,
    p_sensitivity: u.sensitivity,
    p_consent_ref: u.consentRef || null,
    p_sha256: u.sha256,
    p_original_name: u.file.name,
  });
}

/** 비공개 파일을 내려받아 blob: URL 로(공개 URL·외부 이미지 주소를 쓰지 않음, CSP img-src blob: 허용) */
export async function assetBlobUrl(storagePath: string): Promise<string> {
  const { data, error } = await requireSupabase().storage.from(BUCKET).download(storagePath);
  if (error || !data) throw new DataError('forbidden', '파일을 불러올 수 없습니다.');
  return URL.createObjectURL(data);
}

/** 지시 1개 자동 제작 (docs/CONTENT_STUDIO.md 11절). 진행은 서버(작업 상태 트리거)가 한다 */
export type CampaignStatus = 'producing' | 'checking' | 'awaiting_owner' | 'ready' | 'blocked' | 'cancelled';
export interface Campaign {
  id: string;
  content_id: string;
  title: string;
  channel: string;
  stage: string;
  status: CampaignStatus;
  round: number;
  auto_approve: boolean;
  blocked_reason: string | null;
  created_at: string;
  updated_at: string;
  tasks: Partial<Record<'cards' | 'caption' | 'check', { id: string; status: string }>> | null;
}
export interface NewCampaign {
  directive: string;
  channel: string;
  page_count: number;
  required_copy: string[];
  price_terms: string[];
  auto_approve: boolean;
}
function campaignError(e: unknown): DataError {
  const msg = (e as { message?: string })?.message ?? '';
  if (msg.includes('personal data')) return new DataError('invalid', '전화번호·주민등록번호 같은 개인정보는 지시에 넣을 수 없습니다.');
  if (msg.includes('required text too long')) return new DataError('invalid', '꼭 들어갈 문구와 가격·조건은 한 줄에 50자까지입니다.');
  if (msg.includes('directive 10')) return new DataError('invalid', '지시는 10자 이상 적어 주십시오.');
  return e instanceof DataError ? e : toDataError(e);
}
const campaignRpc = async <T>(fn: string, args: Record<string, unknown> = {}): Promise<T> => {
  const { data, error } = await requireSupabase().rpc(fn, args);
  if (error) throw campaignError(error);
  return data as T;
};
export const listCampaigns = () => campaignRpc<Campaign[]>('studio_campaign_list');
/** 정기 실행을 기다리지 않고 바로 만들게 한다. 실패해도 다음 정기 실행이 이어받으므로 화면에는 알리지 않는다 */
export async function kickProduction(): Promise<void> {
  try {
    const token = (await requireSupabase().auth.getSession()).data.session?.access_token;
    if (token) await fetch('/api/studio-kick', { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
  } catch { /* 다음 정기 실행이 처리한다 */ }
}
export async function startCampaign(p: NewCampaign) {
  const made = await campaignRpc<{ campaign_id: string; content_id: string }>('studio_campaign_start', { p });
  await kickProduction();
  return made;
}
export async function retryCampaign(id: string, note: string) {
  await campaignRpc('studio_campaign_retry', { p_id: id, p_note: note });
  await kickProduction();
}
export const cancelCampaign = (id: string) => campaignRpc('studio_campaign_cancel', { p_id: id });
