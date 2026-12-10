import { requireSupabase } from '../lib/supabase';
import type { LayoutDoc, ReviewCriterion, StudioDetail, StudioListRow } from '../lib/studio/types';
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
export const createStudio = (b: NewBrief) => rpc<{ content_id: string; task_id: string }>('studio_create', { p_brief: b });
export const updatePlan = (contentId: string, plan: Record<string, unknown> | null, concept: Record<string, unknown> | null) =>
  rpc<{ ok: boolean }>('studio_update_plan', { p_content_id: contentId, p_plan: plan, p_concept: concept });
export const setStage = (contentId: string, to: string, note: string | null) =>
  rpc<{ stage: string }>('studio_set_stage', { p_content_id: contentId, p_to: to, p_note: note });
export const saveVersion = (contentId: string, body: LayoutDoc, note: string | null, variant: string | null) =>
  rpc<{ version_id: string; version_no: number }>('studio_save_version', { p_content_id: contentId, p_body: body, p_note: note, p_variant: variant });
export const restoreVersion = (versionId: string, note: string | null) =>
  rpc<{ version_id: string; version_no: number }>('studio_restore_version', { p_version_id: versionId, p_note: note });
export const submitReview = (versionId: string, scores: Record<ReviewCriterion, number>, total: number, passed: boolean, issues: string[], comment: string) =>
  rpc('studio_submit_review', {
    p_version_id: versionId,
    p_scores: scores,
    p_total: total,
    p_passed: passed,
    p_issues: issues.map((detail) => ({ detail })),
    p_comment: comment || null,
  });
export const decide = (versionId: string, decision: 'approve' | 'changes' | 'reject', comment: string, rating: number | null) =>
  rpc('studio_decide', { p_version_id: versionId, p_decision: decision, p_comment: comment || null, p_rating: rating });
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
