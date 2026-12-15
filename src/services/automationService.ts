import { requireSupabase } from '../lib/supabase';
import type { AutomationStatus, WorkerRunResponse } from '../types/automation';
import { toDataError } from './errors';

/**
 * 자동 협업 엔진(Phase 2-B) 관리자 RPC. 모두 public SECURITY INVOKER 래퍼 → private 함수에서 역할 재검사.
 * 에이전트 토큰 평문은 발급 응답에서 1회만 받으며 저장하지 않습니다.
 */
async function rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await requireSupabase().rpc(fn, args);
  if (error) throw toDataError(error);
  return data as T;
}

export const getAutomationStatus = () => rpc<AutomationStatus>('auto_get_status', {});

export const setEmergencyStop = (stop: boolean, reason: string) =>
  rpc<{ emergency_stop: boolean; changed: boolean; aborted_ticks?: number }>('auto_set_emergency_stop', { p_stop: stop, p_reason: reason });

/** 정기 자동 실행 켜기(owner) / 끄기(admin 이상). 서버가 역할 재검사·이력·감사 기록 */
export const setSchedule = (enabled: boolean, reason: string) =>
  rpc<{ enabled: boolean; changed: boolean; version?: number }>('auto_set_schedule', { p_enabled: enabled, p_reason: reason });

export const issueAgentToken = (agent: string, label: string, expiresDays: number) =>
  rpc<{ id: string; agent: string; token: string; token_prefix: string; expires_at: string; notice: string }>('auto_issue_agent_token', {
    p_agent: agent,
    p_label: label,
    p_expires_days: expiresDays,
  });

export const revokeAgentToken = (tokenId: string, reason: string) =>
  rpc<{ id: string; revoked_at: string }>('auto_revoke_agent_token', { p_token_id: tokenId, p_reason: reason });

export const reconcileReservation = (reservationId: string, actualKrw: number, note: string) =>
  rpc<{ reservation_id: string; actual_krw: number }>('auto_reconcile_reservation', {
    p_reservation_id: reservationId,
    p_actual_krw: actualKrw,
    p_note: note,
  });

export const setAgentModel = (m: { agent: string; modelCode: string; displayName: string; inputUsdPer1m: number; outputUsdPer1m: number; enabled: boolean }) =>
  rpc<{ agent: string; model_code: string }>('auto_set_agent_model', {
    p_agent: m.agent,
    p_model_code: m.modelCode,
    p_display_name: m.displayName,
    p_input_usd_per_1m: m.inputUsdPer1m,
    p_output_usd_per_1m: m.outputUsdPer1m,
    p_enabled: m.enabled,
  });

/** 관리자 수동 1회 실행 (Netlify /api/collab-worker). 현재 설정 모드(모의/실제)로 실행 */
export async function runWorkerOnce(): Promise<WorkerRunResponse> {
  const { data } = await requireSupabase().auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error('로그인이 필요합니다.');
  const res = await fetch('/api/collab-worker', { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 404) throw new Error('워커 서버 함수가 배포되지 않았습니다 (미연동).');
  const body = (await res.json().catch(() => null)) as WorkerRunResponse | null;
  if (!body) throw new Error(`워커 실행 실패 (HTTP ${res.status})`);
  return body;
}

// ---- 개발 협업 자동화 (dev loop) ----------------------------------------------------------------
export interface DevloopSettings {
  enabled: boolean;
  emergency_stop: boolean;
  review_mode: 'mock' | 'live';
  executor_agent: string;
  reviewer_agent: string;
  repo: string;
  base_branch: string;
  pass_score: number;
  claim_timeout_minutes: number;
  max_fires_per_attempt: number;
  max_fires_per_hour: number;
  review_max_input_tokens: number;
  review_max_output_tokens: number;
  max_diff_bytes: number;
  max_review_errors: number;
  ci_required: boolean;
  allow_self_reported_tests: boolean;
}

export interface DevloopStatus {
  settings: DevloopSettings;
  block_reason: string | null;
  tokens: Array<{ id: string; label: string; prefix: string; created_at: string; expires_at: string; revoked_at: string | null;
                  last_used_at: string | null; use_count: number }>;
  dispatches: Array<{ id: string; task_id: string; title: string; attempt_no: number; fire_no: number; status: string; created_at: string;
                      fired_at: string | null; claimed_at: string | null; finished_at: string | null; http_status: number | null;
                      session_url: string | null; error: string | null }>;
  reviews: Array<{ id: string; task_id: string; title: string; attempt_no: number; mode: 'mock' | 'live'; branch: string; head_sha: string;
                   pr_url: string | null; status: string; score: number | null; error_code: string | null; created_at: string;
                   finished_at: string | null; actual_krw: number | null }>;
  open_tasks: number;
  requests_24h: number;
  failed_requests_24h: number;
}

/** admin 이상 조회 */
export const getDevloopStatus = () => rpc<DevloopStatus>('devloop_get_status', {});
/** 켜기·실제 검수 전환·한도 변경은 owner, 끄기·비상 정지 켜기는 admin (서버 재검사) */
export const updateDevloop = (patch: Partial<DevloopSettings>, reason: string) =>
  rpc<{ changed: boolean; version?: number }>('devloop_update', { p_patch: patch, p_reason: reason });
export const issueDevloopToken = (label: string, expiresDays: number) =>
  rpc<{ id: string; token: string; token_prefix: string; expires_at: string; notice: string }>('devloop_issue_token', {
    p_label: label,
    p_expires_days: expiresDays,
  });
export const revokeDevloopToken = (tokenId: string, reason: string) =>
  rpc<{ revoked: boolean }>('devloop_revoke_token', { p_token_id: tokenId, p_reason: reason });

/** 이미지 생성 비용 가드(Phase 3-A 후속 1). 조회 admin 이상, 비상 정지 켜기 admin · 해제 owner (서버 재검사) */
export interface ImageCostSettings {
  enabled: boolean;
  emergency_stop: boolean;
  usd_krw_rate: number;
  per_call_max_krw: number;
  per_job_krw: number;
  daily_krw: number;
  monthly_krw: number;
  by_provider_monthly_krw: Record<string, number>;
  max_images_per_call: number;
  max_calls_per_job: number;
  reservation_ttl_seconds: number;
  call_timeout_seconds: number;
}
export interface ImageCostStatus {
  settings: ImageCostSettings;
  block_reason: string | null;
  provider_connected: boolean;
  prices: Array<{
    id: string; provider: string; model_code: string; size: string; quality: string; billing_unit: string; currency: string;
    price: Record<string, number>; price_version: string; source_url: string; source_checked_on: string; retired_at: string | null;
  }>;
  reservations: Array<{
    id: string; content_id: string | null; provider: string; model_code: string; size: string; quality: string; image_count: number;
    billing_unit: string; price_version: string; status: string; max_krw: number; actual_krw: number | null; over_estimate: boolean;
    error_code: string | null; reserved_at: string; settled_at: string | null; reconciled_at: string | null;
  }>;
  spend: { today_krw: number; month_krw: number; month_by_provider: Record<string, number> };
  unresolved_uncertain: number;
  in_flight: number;
  recent_denials: Array<{ at: string; action: string; reason: string | null; provider: string | null }>;
}
export const getImageCostStatus = () => rpc<ImageCostStatus>('image_cost_get_status', {});
export const setImageCostEmergencyStop = (stop: boolean, reason: string) =>
  rpc<{ emergency_stop: boolean; changed: boolean; released?: number }>('image_cost_set_emergency_stop', { p_stop: stop, p_reason: reason });
