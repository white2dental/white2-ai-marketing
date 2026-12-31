import type { Json } from '../../types/settings';

/** 설정별 입력 화면 정의와 1차 검증 (DB private.validate_setting 과 같은 규칙, 최종 판단은 DB) */

export type JsonObject = { [key: string]: Json };

export const isObject = (v: Json | undefined): v is JsonObject => !!v && typeof v === 'object' && !Array.isArray(v);

export function getPath(obj: Json, path: string[]): Json | undefined {
  let cur: Json | undefined = obj;
  for (const p of path) {
    if (!isObject(cur)) return undefined;
    cur = cur[p];
  }
  return cur;
}

/** 불변 갱신 */
export function setPath(obj: Json, path: string[], value: Json): Json {
  if (path.length === 0) return value;
  const base: JsonObject = isObject(obj) ? obj : {};
  const [head, ...rest] = path;
  return { ...base, [head]: setPath(base[head] ?? {}, rest, value) };
}

export const TYPED_SETTING_KEYS = [
  'content.monthly_targets',
  'platform.model_assignments',
  'quality.criteria',
  'budget.monthly_krw',
  'generation.limits',
  'monitoring.targets',
  'notification.policy',
  'automation.switches',
  'collab.policy',
  'automation.worker',
  'automation.agent_api',
  'automation.ai_room',
  'automation.ai_room_work',
  'automation.room_production',
  'budget.limits',
] as const;

export const hasTypedEditor = (key: string) => (TYPED_SETTING_KEYS as readonly string[]).includes(key);

export const STAGE_LABELS: Record<string, string> = {
  planning: '기획',
  writing: '글 작성',
  review: '검수',
  image: '이미지',
  video: '영상',
  voice: '음성',
};

/** 단톡방 결론으로 맡기는 글 (DB private.room_work_types 와 같은 목록). 카드뉴스·게시글은 콘텐츠 제작이 맡는다 */
export const ROOM_WORK_TYPE_LABELS: Record<string, string> = {
  analysis: '자료 분석', strategy: '전략 기획', long_form: '긴 글', revise: '글 수정',
};
export const ROOM_WORK_AGENTS: Record<string, string> = { 'gpt-main': 'GPT', 'gemini-main': 'Gemini', 'claude-main': 'Claude' };
export const ROOM_WORK_ASSIGNMENTS: Record<string, string> = { fixed: '아래 담당 그대로', performance: '검수 성적이 확실히 나은 AI로 바꾸기' };

export const QUALITY_WEIGHT_LABELS: Record<string, string> = {
  medical_accuracy: '의료 정확성',
  legal_compliance: '의료광고법 준수',
  brand_tone: '브랜드 톤',
  readability: '가독성',
  visual_quality: '시각 품질',
};

export const GENERATION_FIELDS: Record<string, { label: string; min: number; max: number; unit: string }> = {
  max_generations_per_item: { label: '건당 최대 생성 횟수', min: 0, max: 20, unit: '회' },
  max_retries: { label: '실패 시 재시도 횟수', min: 0, max: 10, unit: '회' },
  retry_backoff_sec: { label: '재시도 간격', min: 0, max: 86400, unit: '초' },
};

export const SOURCE_TYPE_OPTIONS: Record<string, string> = {
  competitor_dental: '경쟁 치과',
  ad_agency: '광고 대행사',
  other_industry: '타 업종',
  ai_technology: 'AI 기술',
  platform_trend: '플랫폼 트렌드',
  media: '언론·미디어',
  other: '기타',
};

export const FREQUENCY_OPTIONS: Record<string, string> = { daily: '매일', weekly: '매주', monthly: '매월', manual: '수동' };
export const SEVERITY_OPTIONS: Record<string, string> = { info: '정보', low: '낮음', medium: '보통', high: '높음', critical: '긴급' };
export const DIGEST_OPTIONS: Record<string, string> = { realtime: '즉시', daily: '매일 요약', weekly: '매주 요약' };
export const CHANNEL_OPTIONS: Record<string, { label: string; connected: boolean }> = {
  dashboard: { label: '대시보드', connected: true },
  email: { label: '이메일', connected: false },
  slack: { label: 'Slack', connected: false },
  kakao: { label: '카카오톡', connected: false },
};

export const AUTOMATION_LABELS: Record<string, string> = {
  content_generation: '콘텐츠 생성',
  quality_review: '품질 검수',
  market_monitoring: '시장 모니터링',
  publishing: '발행',
  cost_guard: '비용 가드',
};

export const COLLAB_FIELDS = {
  lease_minutes: { label: '실행 잠금 유지 시간', min: 5, max: 1440, unit: '분' },
  default_max_attempts: { label: '기본 최대 시도 횟수', min: 1, max: 10, unit: '회' },
} as const;

export const WORKER_MODE_OPTIONS: Record<string, string> = { mock: '모의 (테스트 작업만, 비용 없음)', live: '실제 호출 (운영 작업, 유료)' };

export const WORKER_FIELDS = {
  max_tasks_per_tick: { label: '1회 실행당 최대 작업 수', min: 0, max: 5, unit: '건' },
  max_reviews_per_tick: { label: '1회 실행당 최대 검수 수', min: 0, max: 5, unit: '건' },
  tick_interval_minutes: { label: '정기 실행 간격 (5분 단위)', min: 5, max: 1440, unit: '분' },
  call_timeout_seconds: { label: 'AI 호출 제한 시간 (동기 서버 함수 안에서 1회)', min: 5, max: 40, unit: '초' },
  max_output_tokens: { label: '호출당 최대 출력 토큰', min: 100, max: 32000, unit: '토큰' },
  max_review_calls: { label: '결과 1건당 자동 검수 호출 한도', min: 1, max: 5, unit: '회' },
} as const;

export const AGENT_API_FIELDS = {
  rate_limit_per_minute: { label: '에이전트별 분당 호출 제한', min: 1, max: 600, unit: '회' },
  max_token_days: { label: '토큰 최대 유효 기간', min: 1, max: 365, unit: '일' },
} as const;

export const BUDGET_LIMIT_FIELDS = {
  daily_krw: '일 한도',
  per_task_krw: '작업당 한도',
  per_call_max_krw: '호출 1회 최대',
} as const;

const inRange = (v: Json | undefined, min: number, max: number) => {
  const n = num(v);
  return n != null && n >= min && n <= max;
};

const num = (v: Json | undefined): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** 1차 검증. 오류 메시지(한국어) 또는 null */
export function validateSettingValue(key: string, value: Json): string | null {
  if (!isObject(value)) return null;
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'number' && v < 0) return `${k}: 0 이상이어야 합니다.`;
  }
  switch (key) {
    case 'content.monthly_targets':
      for (const [k, v] of Object.entries(value)) {
        const n = num(v);
        if (n == null || !Number.isInteger(n) || n > 10000) return `${k}: 0~10000 사이의 정수를 입력하십시오.`;
      }
      return null;
    case 'quality.criteria': {
      const p = num(value.pass_score);
      if (p == null || p < 0 || p > 100) return '통과 점수는 0~100 입니다.';
      if (isObject(value.weights)) {
        let sum = 0;
        for (const [k, v] of Object.entries(value.weights)) {
          const n = num(v);
          if (n == null || n < 0 || n > 100) return `가중치 ${QUALITY_WEIGHT_LABELS[k] ?? k}: 0~100 입니다.`;
          sum += n;
        }
        if (sum !== 100) return `가중치 합계가 100 이어야 합니다 (현재 ${sum}).`;
      }
      return null;
    }
    case 'budget.monthly_krw': {
      if (num(value.total) == null) return '월 총 예산을 입력하십시오.';
      const t = num(value.alert_threshold_pct);
      if (t != null && (t < 1 || t > 100)) return '경고 임계치는 1~100% 입니다.';
      if (isObject(value.by_platform)) {
        for (const [k, v] of Object.entries(value.by_platform)) {
          const n = num(v);
          if (n == null || n < 0) return `${k} 예산은 0 이상이어야 합니다.`;
        }
      }
      return null;
    }
    case 'generation.limits':
      for (const [k, v] of Object.entries(value)) {
        const n = num(v);
        const f = GENERATION_FIELDS[k];
        if (n == null || n > (f?.max ?? 86400)) return `${f?.label ?? k}: ${f?.min ?? 0}~${f?.max ?? 86400} 입니다.`;
      }
      return null;
    case 'monitoring.targets': {
      const st = value.source_types;
      if (st !== undefined && (!Array.isArray(st) || st.some((s) => typeof s !== 'string' || !(s in SOURCE_TYPE_OPTIONS))))
        return '알 수 없는 출처 유형이 있습니다.';
      const kw = value.keywords;
      if (kw !== undefined) {
        if (!Array.isArray(kw) || kw.length > 100) return '키워드는 최대 100개입니다.';
        if (kw.some((k) => typeof k !== 'string' || k.trim().length === 0 || k.length > 100)) return '키워드는 1~100자입니다.';
      }
      if (value.default_frequency !== undefined && !(String(value.default_frequency) in FREQUENCY_OPTIONS)) return '확인 주기 값이 올바르지 않습니다.';
      return null;
    }
    case 'notification.policy': {
      if (value.min_severity !== undefined && !(String(value.min_severity) in SEVERITY_OPTIONS)) return '최소 중요도 값이 올바르지 않습니다.';
      if (value.digest !== undefined && !(String(value.digest) in DIGEST_OPTIONS)) return '알림 주기 값이 올바르지 않습니다.';
      const ch = value.channels;
      if (ch !== undefined && (!Array.isArray(ch) || ch.some((c) => typeof c !== 'string' || !(c in CHANNEL_OPTIONS)))) return '알 수 없는 채널이 있습니다.';
      return null;
    }
    case 'automation.switches':
      for (const [k, v] of Object.entries(value)) if (typeof v !== 'boolean') return `${AUTOMATION_LABELS[k] ?? k}: 켜기/끄기 값이어야 합니다.`;
      return null;
    case 'collab.policy': {
      const l = num(value.lease_minutes);
      if (l == null || l < 5 || l > 1440) return '실행 잠금 유지 시간은 5~1440분 입니다.';
      const m = num(value.default_max_attempts);
      if (m == null || m < 1 || m > 10 || !Number.isInteger(m)) return '기본 최대 시도 횟수는 1~10 입니다.';
      if (typeof value.default_requires_approval !== 'boolean' || typeof value.allow_agent_task_creation !== 'boolean')
        return '승인 필요 / 에이전트 작업 등록 허용은 켜기/끄기 값이어야 합니다.';
      return null;
    }
    case 'automation.worker': {
      for (const k of ['enabled', 'emergency_stop', 'auto_review'] as const)
        if (typeof value[k] !== 'boolean') return `${k}: 켜기/끄기 값이어야 합니다.`;
      if (!(String(value.mode) in WORKER_MODE_OPTIONS)) return '실행 모드는 모의 또는 실제 호출입니다.';
      for (const [k, f] of Object.entries(WORKER_FIELDS))
        if (!inRange(value[k], f.min, f.max)) return `${f.label}: ${f.min}~${f.max}${f.unit} 입니다.`;
      // 예약 함수는 5분마다 점검하므로 실제 주기와 맞추려면 5의 배수만 허용(서버도 거부)
      if (Number(value.tick_interval_minutes) % 5 !== 0) return '정기 실행 간격은 5분 단위(5, 10, 15, …)로 입력하십시오.';
      return null;
    }
    case 'automation.agent_api': {
      if (typeof value.require_verified_identity !== 'boolean') return '검증된 신원 강제는 켜기/끄기 값이어야 합니다.';
      for (const [k, f] of Object.entries(AGENT_API_FIELDS))
        if (!inRange(value[k], f.min, f.max)) return `${f.label}: ${f.min}~${f.max}${f.unit} 입니다.`;
      return null;
    }
    case 'automation.ai_room':
      if (typeof value.enabled !== 'boolean') return '실제 회의는 켜기/끄기 값이어야 합니다.';
      if (!inRange(value.monthly_krw, 0, 1e7) || !inRange(value.per_meeting_krw, 0, 1e7)) return '한도는 0~10,000,000원 입니다.';
      if (value.enabled && (!value.monthly_krw || !value.per_meeting_krw)) return '실제 회의를 켜려면 월 한도와 회의 1번 한도를 먼저 정하십시오.';
      return inRange(value.max_output_tokens, 500, 8000) ? null : '발언 1번 최대 길이는 500~8000토큰 입니다.';
    case 'automation.ai_room_work': {
      if (typeof value.enabled !== 'boolean') return '제작 실행은 켜기/끄기 값이어야 합니다.';
      if (typeof value.assignment !== 'string' || !(value.assignment in ROOM_WORK_ASSIGNMENTS)) return '담당 정하는 방식을 고르십시오.';
      if (![1, 2, 3].includes(value.max_attempts as number)) return '작성 횟수는 1~3회 입니다.';
      const agents = isObject(value.agents) ? value.agents : {};
      return Object.keys(ROOM_WORK_TYPE_LABELS).every((k) => typeof agents[k] === 'string' && (agents[k] as string) in ROOM_WORK_AGENTS) ? null : '업무마다 담당 AI를 고르십시오.';
    }
    case 'automation.room_production':
      return typeof value.enabled === 'boolean' ? null : '자동 제작은 켜기/끄기 값이어야 합니다.';
    case 'budget.limits': {
      for (const k of ['daily_krw', 'per_task_krw', 'per_call_max_krw', 'usd_krw_rate'])
        if (num(value[k]) == null) return `${k}: 숫자를 입력하십시오 (0 = 미설정).`;
      if ((num(value.usd_krw_rate) ?? 0) > 100000) return '환율 값이 범위를 벗어났습니다.';
      return null;
    }
    default:
      return null;
  }
}

/** budget.limits 에서 미설정(0) 항목 → 실제 호출 차단 사유 */
export function missingBudgetLimits(value: Json): string[] {
  if (!isObject(value)) return ['전체'];
  const out: string[] = [];
  for (const [k, l] of Object.entries(BUDGET_LIMIT_FIELDS)) if (!(num(value[k]) ?? 0)) out.push(l);
  if (!(num(value.usd_krw_rate) ?? 0)) out.push('환율');
  return out;
}

/** 변경된 최상위·하위 항목 요약 (저장 전 확인용) */
export function diffPaths(before: Json, after: Json, prefix = ''): string[] {
  if (isObject(before) && isObject(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    return [...keys].flatMap((k) => diffPaths(before[k], after[k], prefix ? `${prefix}.${k}` : k));
  }
  return JSON.stringify(before) === JSON.stringify(after) ? [] : [prefix || '(값)'];
}
