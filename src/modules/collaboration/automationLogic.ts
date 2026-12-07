import type { BadgeTone } from '../../components/ui/badgeTone';
import type { ServerConnections } from '../../services/systemService';
import type { AutomationStatus, WorkerTick } from '../../types/automation';

export const TICK_STATUS_LABELS: Record<WorkerTick['status'], string> = {
  running: '실행 중',
  completed: '완료',
  failed: '실패',
  aborted: '중단(비상 정지)',
  expired: '시간 초과 회수',
};
export const TICK_TRIGGER_LABELS: Record<WorkerTick['trigger'], string> = { manual: '관리자 1회 실행', scheduled: '정기 실행', test: '테스트' };
export const RESERVATION_STATUS_LABELS: Record<string, string> = {
  reserved: '예약(호출 전)',
  dispatched: '호출 중',
  committed: '정산 완료',
  released: '해제(과금 없음)',
  uncertain: '과금 불확실',
};
export const WORKER_MODE_LABELS = { mock: '모의', live: '실제 호출' } as const;

export function tickTone(s: WorkerTick['status']): BadgeTone {
  return s === 'completed' ? 'good' : s === 'running' ? 'info' : s === 'aborted' || s === 'expired' ? 'serious' : 'critical';
}

/** 실제 유료 호출을 막고 있는 사유 목록 (비어 있으면 실제 호출 가능). conn 이 null 이면 서버 연결 여부 확인 불가로 표시 */
export function liveBlockers(s: AutomationStatus, conn: ServerConnections | null): string[] {
  const out: string[] = [];
  if (s.worker.emergency_stop) out.push('비상 정지 중');
  if (s.worker.mode !== 'live') out.push('실행 모드가 모의입니다');
  if (!s.worker.enabled) out.push('자동 실행 스위치 꺼짐');
  const b = s.budget_limits;
  const missing = [
    !b.daily_krw && '일 한도',
    !b.per_task_krw && '작업당 한도',
    !b.per_call_max_krw && '호출 1회 최대',
    !b.usd_krw_rate && '환율',
    !s.budget_monthly.total && '월 총 예산',
  ].filter(Boolean);
  if (missing.length) out.push(`예산 미설정: ${missing.join(', ')}`);
  for (const a of s.agents) {
    if (!a.is_enabled) out.push(`${a.name}: 협업 참여 꺼짐`);
    if (!a.model) out.push(`${a.name}: 모델 미설정`);
    else if (!a.model_enabled) out.push(`${a.name}: 모델 비활성`);
    if (a.platform && !(s.budget_monthly.by_platform?.[a.platform] ?? 0)) out.push(`${a.name}: ${a.platform} 월 예산 미설정`);
    if (conn == null) {
      out.push(`${a.name}: API 키 설정 여부 확인 불가`);
      continue;
    }
    if (a.platform && !conn.providers[a.platform]) out.push(`${a.name}: ${a.platform} API 키 연결 미설정`);
    if (!conn.worker_tokens[a.code]) out.push(`${a.name}: 워커 토큰 연결 미설정`);
  }
  return out;
}

/** 다음 자동 점검 시각 표시 */
export function nextCheckLabel(s: AutomationStatus, fmt: (iso: string) => string): string {
  if (s.worker.emergency_stop) return '비상 정지 중 — 자동 실행 없음';
  if (!s.scheduled_deployed) return '정기 실행 미배포 (관리자 승인 후 배포) — 자동 점검 없음';
  if (!s.worker.enabled) return '자동 실행 스위치 꺼짐 — 자동 점검 없음';
  return s.next_tick_at ? fmt(s.next_tick_at) : '첫 실행 대기';
}

/** 한도 대비 사용률(%) — 한도 0(미설정)이면 null */
export function usagePct(used: number, limit: number | undefined | null): number | null {
  if (!limit || limit <= 0) return null;
  return Math.round((used / limit) * 1000) / 10;
}

export function validateIssueToken(label: string, days: number, maxDays: number): string | null {
  if (!label.trim() || label.length > 100) return '용도(라벨)를 1~100자로 입력하십시오.';
  if (!Number.isInteger(days) || days < 1 || days > maxDays) return `유효 기간은 1~${maxDays}일입니다.`;
  return null;
}

export function validateModelForm(m: { modelCode: string; inputUsd: number; outputUsd: number }): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{1,99}$/.test(m.modelCode)) return '공급사 공식 문서의 모델 ID 를 그대로 입력하십시오 (영문·숫자·.-_:/).';
  for (const v of [m.inputUsd, m.outputUsd]) if (!Number.isFinite(v) || v < 0 || v > 1000) return '단가는 0~1000 USD(100만 토큰당) 입니다.';
  return null;
}
