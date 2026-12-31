/**
 * Content Studio 레이아웃 문서(w2.layout.v1) — content_versions.body 에 저장되는 구조.
 * 한글 문구는 AI 이미지에 그려 넣지 않고 이 문서의 텍스트로 보관·렌더링한다(편집 가능·원문 일치 검사 가능).
 */
export type Ratio = '1:1' | '2:1' | '9:16' | '10:7' | '4:3' | '4:5' | '1.91:1' | 'custom';
export type Deliverable = 'ad_image' | 'card_news';
/** 관리자 확정 범위(2026-12-10): 우선 Instagram·Facebook Pages·Threads, 조건부 Google 비즈니스 프로필·YouTube 커뮤니티.
 *  Naver·Kakao·TikTok·홈페이지 게시는 범위 밖. other = 발행 연동 없는 내부·수동 용도 */
export type PublishChannel =
  | 'instagram_feed'
  | 'instagram_story'
  | 'facebook_page'
  | 'threads'
  | 'google_business_profile'
  | 'youtube_community';
export type Channel = PublishChannel | 'other';
export type Stage =
  | 'brief'
  | 'plan'
  | 'copy_concept'
  | 'production'
  | 'review'
  | 'revision'
  | 'approved'
  | 'rejected'
  | 'cancelled'
  | 'withdrawn';
export type TemplateId = 'cover' | 'headline' | 'offer' | 'list' | 'closing' | 'postcard';
export type DeliveryFormat = 'png' | 'jpg' | 'svg' | 'pdf' | 'json';

export interface Format {
  ratio: Ratio;
  width: number;
  height: number;
}

export const TEXT_FIELDS = ['eyebrow', 'headline', 'body', 'price', 'conditions', 'cta', 'footnote'] as const;
export type TextField = (typeof TEXT_FIELDS)[number];
export type PageTexts = Partial<Record<TextField, string>>;

export interface LayoutPage {
  template: TemplateId;
  texts: PageTexts;
  /** list 템플릿 항목 (원문 검사에는 texts 만 사용하므로 필수 문구는 texts 에 둔다) */
  items?: string[];
  background?: { color?: string; asset_id?: string | null };
  /** 사진 칸(의료진·시설·임상 사진). 잠금 자산은 잘라내지 않고(meet) 원본 비율로만 배치 */
  photo?: { asset_id: string | null };
}

export interface LayoutDoc {
  schema: 'w2.layout.v1';
  format: Format;
  brand: { primary: string; accent: string; ink?: string; paper?: string; logo_asset_id?: string | null; name?: string };
  pages: LayoutPage[];
  /** 자동 제작에서 AI 가 고른 색·배치 이름(기록용. 그리기에는 brand·template 만 쓴다) */
  style?: { design: string; layout: string };
}

export interface StudioBrief {
  content_id: string;
  deliverable: Deliverable;
  brand: string;
  branch: string | null;
  purpose: string;
  channel: Channel;
  formats: Format[];
  page_count: number;
  audience: string | null;
  required_copy: string[];
  price_terms: string[];
  reference_notes: string | null;
  tone: string | null;
  prohibitions: string[];
  delivery_formats: DeliveryFormat[];
  stage: Stage;
  plan: Record<string, unknown> | null;
  concept: Record<string, unknown> | null;
  task_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface LintIssue {
  code: string;
  severity: 'block' | 'warn';
  detail?: unknown;
}
export interface LintResult {
  ok: boolean;
  issues: LintIssue[];
  has_mock?: boolean;
  checked_at?: string;
}

export interface StudioVersion {
  id: string;
  version_no: number;
  body: LayoutDoc;
  change_note: string | null;
  variant_label: string | null;
  lint: LintResult | null;
  has_mock: boolean;
  locked_at: string | null;
  created_at: string;
  created_by_actor: 'user' | 'agent' | 'system';
  created_by_agent: string | null;
}

export type AssetRole =
  | 'logo'
  | 'doctor_photo'
  | 'clinical_photo'
  | 'facility_photo'
  | 'reference'
  | 'final_artwork'
  | 'ai_background'
  | 'other';
export type Sensitivity = 'none' | 'staff_face' | 'clinical' | 'patient_identifiable';

export interface StudioAsset {
  id: string;
  asset_role: AssetRole | null;
  storage_path: string | null;
  mime_type: string | null;
  file_size: number | null;
  width: number | null;
  height: number | null;
  locked: boolean;
  sensitivity: Sensitivity;
  consent_ref: boolean;
  is_mock: boolean;
  original_name: string | null;
  generation_meta: Record<string, unknown>;
  /** client_declared = 브라우저 신고값만, server_verified = 서버가 실제 바이트로 계산·일치, mismatch = 불일치 */
  sha256_source?: 'client_declared' | 'server_verified' | 'mismatch';
  verified_at?: string | null;
  storage_object_id?: string | null;
  created_at: string;
}

export const REVIEW_CRITERIA = [
  'korean_text',
  'typography_layout',
  'brand_consistency',
  'format_spec',
  'anatomy_photo',
  'medical_ad_compliance',
  'channel_fit',
  'price_terms_match',
  'final_visual',
] as const;
export type ReviewCriterion = (typeof REVIEW_CRITERIA)[number];

export interface StudioReview {
  id: string;
  version_id: string;
  reviewer_type: 'user' | 'agent' | 'system';
  reviewer_agent: string | null;
  reviewer_user: string | null;
  total_score: number;
  passed: boolean;
  criteria_scores: Partial<Record<ReviewCriterion, number>>;
  issues: unknown[];
  comment: string | null;
  reviewed_at: string;
}

export interface ReviewPolicy {
  keys: ReviewCriterion[];
  critical_keys: ReviewCriterion[];
  pass_score: number;
  critical_min: number;
  criterion_min: number;
}

export interface StudioGate {
  ok: boolean;
  reasons: string[];
  lint: LintResult;
  integrity?: { asset_id: string; code: string }[];
  policy?: ReviewPolicy;
  pass_score: number;
  passing_reviewers: number;
  agent_reviewers: number;
  human_reviewers?: number;
}

export interface StudioManifest {
  id: string;
  version_id: string;
  manifest_sha256: string;
  created_at: string;
  page_count: number;
  asset_count: number;
  revoked_at: string | null;
  revoke_reason: string | null;
}

export interface PublishCheck {
  ok: boolean;
  reasons: string[];
  manifest_id?: string;
  manifest_sha256?: string;
  version_id?: string;
  checked_at?: string;
}

/** 발행 준비(Phase 5 Publishing Center 연결용 데이터). 실제 게시·계정 연결 없음 */
export interface PublishPlan {
  id: string;
  channel: PublishChannel;
  account_ref: string | null;
  language: string;
  caption: string;
  hashtags: string[];
  link_url: string | null;
  cta: string | null;
  page_order: number[];
  scheduled_at: string | null;
  status: 'draft' | 'cancelled';
  warnings: string[] | null;
  snapshot_sha256: string;
  created_at: string;
}

export interface StudioEvent {
  from_stage: Stage | null;
  to_stage: Stage;
  version_id: string | null;
  actor_type: 'user' | 'agent' | 'system';
  actor_agent: string | null;
  note: string | null;
  created_at: string;
}

export interface StudioApproval {
  id: string;
  version_id: string | null;
  status: 'pending' | 'approved' | 'rejected' | 'changes_requested';
  decided_at: string | null;
  rating: number | null;
  comment: string | null;
}

export interface StudioDetail {
  content: { id: string; title: string; status: string; current_version_id: string | null; content_type: string };
  brief: StudioBrief;
  versions: StudioVersion[];
  assets: StudioAsset[];
  reviews: StudioReview[];
  approvals: StudioApproval[];
  events: StudioEvent[];
  gate: StudioGate | null;
  manifests?: StudioManifest[];
  publish_plans?: PublishPlan[];
  publish_check?: PublishCheck | null;
}

export interface StudioListRow {
  id: string;
  title: string;
  deliverable: Deliverable;
  brand: string;
  branch: string | null;
  channel: Channel;
  stage: Stage;
  formats: Format[];
  page_count: number;
  task_id: string | null;
  updated_at: string;
  versions: number | null;
  current: { version_no: number; lint_ok: boolean | null; has_mock: boolean; locked: boolean } | null;
}
