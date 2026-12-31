import { describe, expect, it } from 'vitest';
import { diffPaths, getPath, hasTypedEditor, missingBudgetLimits, setPath, validateSettingValue } from '../src/modules/settings/settingSchema';

// 마이그레이션 기본값과 동일한 값 (모두 통과해야 함)
const DEFAULTS: Record<string, unknown> = {
  'content.monthly_targets': { column: 0, card_news: 0, image: 0, short_video: 0, long_video: 0, blog: 0, sns_post: 0, ad_creative: 0 },
  'quality.criteria': {
    pass_score: 85,
    weights: { medical_accuracy: 30, legal_compliance: 20, brand_tone: 15, readability: 15, visual_quality: 20 },
    require_admin_approval: true,
  },
  'budget.monthly_krw': { total: 0, by_platform: { openai: 0, anthropic: 0 }, alert_threshold_pct: 80, hard_stop_on_exceed: true },
  'generation.limits': { max_generations_per_item: 3, max_retries: 2, retry_backoff_sec: 60 },
  'monitoring.targets': { source_types: ['competitor_dental', 'ad_agency', 'other_industry', 'ai_technology'], default_frequency: 'weekly', keywords: [] },
  'notification.policy': { min_severity: 'medium', digest: 'daily', channels: ['dashboard'] },
  'automation.switches': { content_generation: false, quality_review: false, market_monitoring: false, publishing: false, cost_guard: false },
  'collab.policy': { lease_minutes: 60, default_max_attempts: 3, default_requires_approval: true, allow_agent_task_creation: true },
  'automation.worker': { enabled: false, mode: 'mock', emergency_stop: false, max_tasks_per_tick: 1, max_reviews_per_tick: 1, auto_review: true, tick_interval_minutes: 15, call_timeout_seconds: 25, max_output_tokens: 2000, max_review_calls: 2 },
  'automation.agent_api': { require_verified_identity: false, rate_limit_per_minute: 60, max_token_days: 90 },
  'automation.ai_room_work': { enabled: false, assignment: 'fixed', max_attempts: 3, agents: { sns_copy: 'gpt-main', card_copy: 'gpt-main', analysis: 'gemini-main', strategy: 'gemini-main', long_form: 'claude-main', revise: 'claude-main' } },
  'budget.limits': { daily_krw: 0, per_task_krw: 0, per_call_max_krw: 0, usd_krw_rate: 0 },
};

describe('validateSettingValue', () => {
  it('마이그레이션 기본값은 모두 통과하고 입력 화면이 있다', () => {
    for (const [k, v] of Object.entries(DEFAULTS)) {
      expect(validateSettingValue(k, v as never), k).toBeNull();
      expect(hasTypedEditor(k), k).toBe(true);
    }
  });
  it('가중치 합계 100 강제', () => {
    const v = setPath(DEFAULTS['quality.criteria'] as never, ['weights', 'brand_tone'], 10);
    expect(validateSettingValue('quality.criteria', v)).toMatch(/합계/);
  });
  it('음수 금지', () => {
    expect(validateSettingValue('generation.limits', { max_retries: -1 })).toMatch(/0 이상/);
  });
  it('허용되지 않은 출처 유형/채널/주기 거부', () => {
    expect(validateSettingValue('monitoring.targets', { source_types: ['unknown'] })).toBeTruthy();
    expect(validateSettingValue('notification.policy', { channels: ['sms'] })).toBeTruthy();
    expect(validateSettingValue('notification.policy', { digest: 'hourly' })).toBeTruthy();
  });
  it('키워드 길이·개수 제한', () => {
    expect(validateSettingValue('monitoring.targets', { keywords: [''] })).toBeTruthy();
    expect(validateSettingValue('monitoring.targets', { keywords: Array.from({ length: 101 }, (_, i) => `k${i}`) })).toBeTruthy();
  });
  it('자동화 스위치는 boolean', () => {
    expect(validateSettingValue('automation.switches', { publishing: 1 })).toBeTruthy();
  });
  it('공동 작업 정책 범위', () => {
    expect(validateSettingValue('collab.policy', { ...(DEFAULTS['collab.policy'] as object), lease_minutes: 2 } as never)).toMatch(/5~1440/);
    expect(validateSettingValue('collab.policy', { ...(DEFAULTS['collab.policy'] as object), default_max_attempts: 11 } as never)).toBeTruthy();
  });
  it('예산 경고 임계치 범위', () => {
    expect(validateSettingValue('budget.monthly_krw', { total: 0, alert_threshold_pct: 0 })).toBeTruthy();
  });
});

describe('Phase 2-B 설정', () => {
  it('워커 모드·범위', () => {
    expect(validateSettingValue('automation.worker', { ...(DEFAULTS['automation.worker'] as object), mode: 'turbo' } as never)).toBeTruthy();
    expect(validateSettingValue('automation.worker', { ...(DEFAULTS['automation.worker'] as object), max_tasks_per_tick: 9 } as never)).toMatch(/0~5/);
    expect(validateSettingValue('automation.worker', { ...(DEFAULTS['automation.worker'] as object), enabled: 'yes' } as never)).toBeTruthy();
    // 동기 서버 함수 제한: 호출 제한 시간 40초 초과 거부, 검수 호출 한도 1~5
    expect(validateSettingValue('automation.worker', { ...(DEFAULTS['automation.worker'] as object), call_timeout_seconds: 600 } as never)).toMatch(/5~40/);
    expect(validateSettingValue('automation.worker', { ...(DEFAULTS['automation.worker'] as object), tick_interval_minutes: 7 } as never)).toMatch(/5분 단위/);
    expect(validateSettingValue('automation.worker', { ...(DEFAULTS['automation.worker'] as object), tick_interval_minutes: 30 } as never)).toBeNull();
    expect(validateSettingValue('automation.worker', { ...(DEFAULTS['automation.worker'] as object), max_review_calls: 0 } as never)).toMatch(/1~5/);
  });
  it('에이전트 API 정책 범위', () => {
    expect(validateSettingValue('automation.agent_api', { require_verified_identity: true, rate_limit_per_minute: 0, max_token_days: 90 })).toBeTruthy();
  });
  it('예산 한도: 미설정(0) 항목 표시', () => {
    expect(missingBudgetLimits(DEFAULTS['budget.limits'] as never)).toEqual(['일 한도', '작업당 한도', '호출 1회 최대', '환율']);
    expect(missingBudgetLimits({ daily_krw: 1, per_task_krw: 1, per_call_max_krw: 1, usd_krw_rate: 1400 })).toEqual([]);
    expect(validateSettingValue('budget.limits', { daily_krw: '1', per_task_krw: 0, per_call_max_krw: 0, usd_krw_rate: 0 })).toBeTruthy();
  });
});

describe('setPath / getPath / diffPaths', () => {
  it('불변 갱신', () => {
    const a = { x: { y: 1 }, z: 2 };
    const b = setPath(a, ['x', 'y'], 5);
    expect(a.x.y).toBe(1);
    expect(getPath(b, ['x', 'y'])).toBe(5);
    expect(getPath(b, ['z'])).toBe(2);
  });
  it('변경 경로 요약', () => {
    expect(diffPaths({ a: 1, b: { c: [1] } }, { a: 1, b: { c: [1, 2] } })).toEqual(['b.c']);
    expect(diffPaths({ a: 1 }, { a: 1 })).toEqual([]);
  });
});
