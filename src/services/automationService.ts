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
