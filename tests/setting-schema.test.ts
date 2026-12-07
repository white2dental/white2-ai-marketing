import { describe, expect, it } from 'vitest';
import { diffPaths, getPath, hasTypedEditor, setPath, validateSettingValue } from '../src/modules/settings/settingSchema';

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
