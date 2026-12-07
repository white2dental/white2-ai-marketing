import { requireSupabase } from '../lib/supabase';
import type { Bucket, PeriodRange } from '../lib/period';
import type { DashboardOverview } from '../types/dashboard';
import { toDataError } from './errors';

export async function fetchDashboardOverview(range: PeriodRange, bucket: Bucket): Promise<DashboardOverview> {
  const { data, error } = await requireSupabase().rpc('get_dashboard_overview', {
    p_from: range.from.toISOString(),
    p_to: range.to.toISOString(),
    p_bucket: bucket,
  });
  if (error) throw toDataError(error);
  return data as DashboardOverview;
}
