/** 이미지 비용 가드 화면 문구·미설정 항목 (판정은 서버) */
export const IMAGE_COST_REASON_LABELS: Record<string, string> = {
  GUARD_DISABLED: '꺼짐(기본)',
  EMERGENCY_STOP: '이미지 비상 정지',
  WORKER_EMERGENCY_STOP: '자동 협업 비상 정지',
  PRICE_NOT_CONFIGURED: '단가 미등록',
  FX_RATE_NOT_CONFIGURED: '환율 미설정',
  BUDGET_NOT_CONFIGURED: '한도 미설정',
  PROVIDER_BUDGET_NOT_CONFIGURED: '공급사 월 한도 미설정',
  PER_CALL_LIMIT: '1회 한도 초과',
  JOB_LIMIT: '작업당 한도 초과',
  DAILY_LIMIT: '일 한도 초과',
  MONTHLY_LIMIT: '월 한도 초과',
  PROVIDER_MONTHLY_LIMIT: '공급사 월 한도 초과',
  JOB_CALL_LIMIT: '작업당 호출 수 초과',
  IMAGE_COUNT_LIMIT: '1회 장수 초과',
  CALL_IN_PROGRESS: '같은 작업 진행 중',
  CALL_IN_FLIGHT: '같은 작업 호출 중',
  BILLING_UNCERTAIN: '과금 불확실(대사 필요)',
  PROVIDER_BILLING_UNCERTAIN: '공급사 과금 불확실(대사 필요)',
  STAGE_NOT_ALLOWED: '제작 단계 아님(검수·승인 이후)',
  CONTENT_NOT_FOUND: '제작 건 없음',
  REFERENCE_TRANSFER_NOT_ALLOWED: '외부 전송 불가 참조 자산',
  REQUEST_KEY_CONFLICT: '같은 요청 키·다른 조건',
  REQUEST_KEY_USED: '이미 사용된 요청 키',
  PRICING_CHANGED: '단가·환율 변경',
  RESERVATION_EXPIRED: '예약 만료',
  EXPIRED_NOT_DISPATCHED: '예약 만료(호출 없음)',
  DISPATCHED_NOT_SETTLED: '호출 후 정산 없음',
  NOT_SENT: '전송 전 중단',
  TIMEOUT: '시간 초과',
};

export const IMAGE_COST_STATUS_LABELS: Record<string, string> = {
  reserved: '예약', dispatched: '호출 중', committed: '정산 완료', released: '해제(0원)', uncertain: '과금 불확실',
};

export interface ImageCostLimitInput {
  usd_krw_rate: number;
  per_call_max_krw: number;
  per_job_krw: number;
  daily_krw: number;
  monthly_krw: number;
  by_provider_monthly_krw: Record<string, number>;
}

/** 0(미설정) 한도 이름. 공급사 월 한도는 하나도 없을 때만 표시 */
export function imageCostLimitsMissing(s: ImageCostLimitInput): string[] {
  const out: string[] = [];
  if (!(s.per_call_max_krw > 0)) out.push('1회');
  if (!(s.per_job_krw > 0)) out.push('작업당');
  if (!(s.daily_krw > 0)) out.push('일');
  if (!(s.monthly_krw > 0)) out.push('월');
  if (!Object.values(s.by_provider_monthly_krw ?? {}).some((v) => v > 0)) out.push('공급사 월');
  if (!(s.usd_krw_rate > 0)) out.push('환율(USD 단가용)');
  return out;
}
