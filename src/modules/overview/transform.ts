import { fmtBucketLabel } from '../../lib/format';
import type { DashboardOverview } from '../../types/dashboard';

/**
 * 선택 기간에 실제 운영 데이터가 하나도 없는지 (가짜 데이터로 채우지 않고 빈 상태를 안내하기 위함).
 * 승인 대기·알림처럼 기간과 무관한 현재 시점 지표는 판단에서 제외합니다.
 */
export function isOperationallyEmpty(d: DashboardOverview): boolean {
  return (
    d.content_totals.total === 0 &&
    d.quality_summary.reviews === 0 &&
    d.run_summary.total === 0 &&
    d.usage_by_platform.every((p) => p.requests === 0 && p.cost_krw === 0) &&
    d.market.new_in_period === 0
  );
}

export function trendLabels(d: DashboardOverview): string[] {
  return d.content_trend.map((t) => fmtBucketLabel(t.bucket, d.period.bucket));
}

export function qualityLabels(d: DashboardOverview): string[] {
  return d.quality_trend.map((t) => fmtBucketLabel(t.bucket, d.period.bucket));
}

/** 리뷰가 0건인 구간은 0점이 아니라 '데이터 없음(null)'으로 표시 */
export function qualityScores(d: DashboardOverview): (number | null)[] {
  return d.quality_trend.map((t) => (t.reviews > 0 && t.avg_score != null ? Number(t.avg_score) : null));
}

export function connectedPlatformCount(d: DashboardOverview): number {
  return d.usage_by_platform.filter((p) => p.integration_status === 'connected').length;
}
