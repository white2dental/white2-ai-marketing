import { describe, expect, it } from 'vitest';
import { isOperationallyEmpty, qualityScores } from '../src/modules/overview/transform';
import { toDataError } from '../src/services/errors';
import type { DashboardOverview } from '../src/types/dashboard';

function emptyOverview(): DashboardOverview {
  return {
    period: { from: '', to: '', bucket: 'day', timezone: 'Asia/Seoul' },
    content_totals: { total: 0, draft: 0, in_production: 0, in_review: 0, completed: 0, on_hold: 0, failed: 0, archived: 0 },
    content_trend: [{ bucket: '2026-12-01', created: 0, completed: 0 }],
    content_by_type: [],
    usage_by_platform: [
      { platform_code: 'openai', platform_name: 'OpenAI', integration_status: 'not_connected', requests: 0, cost_krw: 0, cost_usd: 0 },
    ],
    cost_total_krw: 0,
    quality_trend: [
      { bucket: '2026-12-01', avg_score: null, reviews: 0 },
      { bucket: '2026-12-02', avg_score: 88.5, reviews: 2 },
    ],
    quality_by_platform: [],
    quality_summary: { reviews: 0, avg_score: null, pass_rate: null },
    pending_approvals: 0,
    task_status: { queued: 0, in_progress: 0, awaiting_approval: 0, on_hold: 0, failed_in_period: 0, done_in_period: 0 },
    agents: [],
    recent_runs: [],
    run_summary: { total: 0, succeeded: 0, failed: 0 },
    market: { new_in_period: 0, unreviewed: 0, sources_active: 0, recent: [] },
    notifications: { unread: 0, recent: [] },
  };
}

describe('dashboard transform', () => {
  it('detects operationally empty data', () => {
    expect(isOperationallyEmpty(emptyOverview())).toBe(true);
    const d = emptyOverview();
    d.content_totals.total = 1;
    expect(isOperationallyEmpty(d)).toBe(false);
  });

  it('shows buckets without reviews as null, not 0', () => {
    expect(qualityScores(emptyOverview())).toEqual([null, 88.5]);
  });
});

describe('toDataError', () => {
  it('maps missing function to schema_missing', () => {
    expect(toDataError({ code: 'PGRST202', message: 'x' }).kind).toBe('schema_missing');
  });
  it('maps 42501 to forbidden and 40001 to conflict', () => {
    expect(toDataError({ code: '42501' }).kind).toBe('forbidden');
    expect(toDataError({ code: '40001' }).kind).toBe('conflict');
  });
});
