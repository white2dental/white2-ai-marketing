import type { BadgeTone } from '../../components/ui/badgeTone';
import type { ServerConnections } from '../../services/systemService';
import type { AutomationStatus, ScheduleRun, ScheduleStatus, WorkerTick } from '../../types/automation';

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

/** 정기 실행 차단 사유(서버 코드) → 화면 문구 */
export const SCHEDULE_BLOCK_LABELS: Record<string, string> = {
  NOT_DEPLOYED: '예약 함수 신호 없음 — 미배포 또는 최근 12분 동안 실행되지 않음',
  NOT_PRODUCTION_DEPLOY: '운영 배포가 아님(미리보기·브랜치 배포)',
  SCHEDULE_DISABLED: '정기 실행 스위치 꺼짐',
  EMERGENCY_STOP: '비상 정지 중',
  WORKER_DISABLED: '자동 협업 워커의 실제 호출 스위치 꺼짐',
  INTERVAL_NOT_ALIGNED: '정기 실행 간격이 5분 단위가 아님',
  PREVIOUS_RUN_ACTIVE: '이전 정기 실행이 아직 진행 중',
  SLOT_DONE: '이번 주기는 이미 실행함',
  TICK_RUNNING: '다른 실행(수동 등)이 진행 중 — 다음 점검에서 다시 판정',
  // 실행 기록 사유
  ALREADY_RUNNING: '다른 실행(수동 등)이 먼저 시작 — 다음 주기로 이월',
  MODE_CHANGED: '트리거 후 실행 모드 변경 — 시작하지 않음',
  NOT_STARTED: '트리거 후 10분 안에 시작되지 않아 회수',
  NOT_FINISHED: '30분 안에 종료 기록이 없어 회수(워커 중단 추정)',
  START_TOO_LATE: '트리거 후 10분이 지나 시작 거부',
  TRIGGER_SECRET_NOT_CONFIGURED: '트리거 서명 비밀 미설정 — 실행 안 함',
  SITE_URL_NOT_AVAILABLE: '사이트 주소 확인 불가 — 실행 안 함',
  TRIGGER_TIMEOUT: '트리거 전송 시간 초과 — 실행 안 함',
  TRIGGER_SEND_FAILED: '트리거 전송 실패 — 실행 안 함',
  WORKER_TOKENS_NOT_CONFIGURED: '워커 토큰 미설정 — 실행 안 함',
  TICK_FAILED: '워커 실행 실패(작업 실행 기록 참조)',
  TICK_ABORTED: '워커 실행 중단(비상 정지 등)',
};
export const SCHEDULE_RUN_STATUS_LABELS: Record<ScheduleRun['status'], string> = {
  dispatched: '트리거 전송',
  running: '실행 중',
  completed: '완료',
  failed: '실패',
  skipped: '건너뜀',
  lost: '회수(응답 없음)',
};
export function scheduleRunTone(s: ScheduleRun['status']): BadgeTone {
  return s === 'completed' ? 'good' : s === 'running' || s === 'dispatched' ? 'info' : s === 'skipped' ? 'neutral' : 'critical';
}
export const scheduleBlockLabel = (code: string | null | undefined) => {
  if (!code) return null;
  if (SCHEDULE_BLOCK_LABELS[code]) return SCHEDULE_BLOCK_LABELS[code];
  if (code.startsWith('TRIGGER_HTTP_')) return `백그라운드 워커가 트리거를 받지 않음(HTTP ${code.slice(13)}) — 실행 안 함`;
  return code;   // 모르는 코드는 숨기지 않고 그대로 표시
};

/** 정기 실행 표시 상태 — 서버 값만 사용(구버전 서버면 "미연동") */
export function scheduleState(sc: ScheduleStatus | undefined): { tone: BadgeTone; label: string } {
  if (!sc) return { tone: 'neutral', label: '미연동 (Phase 2-C 마이그레이션 미적용)' };
  if (!sc.deployed) return { tone: 'neutral', label: '미배포 (신호 없음)' };
  if (sc.blocked_reason) return { tone: 'serious', label: '배포됨 · 실행 차단' };
  return { tone: 'good', label: '동작' };
}

/** 다음 자동 점검 시각 표시 — 서버가 계산한 next_tick_at 만 사용 */
export function nextCheckLabel(s: AutomationStatus, fmt: (iso: string) => string): string {
  if (s.worker.emergency_stop) return '비상 정지 중 — 자동 실행 없음';
  if (!s.schedule) return '정기 실행 미연동 — 자동 점검 없음';
  if (!s.scheduled_deployed) return '정기 실행 미배포 (예약 함수 신호 없음) — 자동 점검 없음';
  if (s.schedule.blocked_reason) return `${scheduleBlockLabel(s.schedule.blocked_reason)} — 자동 실행 없음`;
  return s.next_tick_at ? `${fmt(s.next_tick_at)} 이후 첫 5분 점검` : '판정 대기';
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
