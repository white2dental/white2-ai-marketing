import { useEffect, useState } from 'react';
import type { Bucket, PeriodRange } from '../../lib/period';
import { DataError, toDataError } from '../../services/errors';
import { fetchDashboardOverview } from '../../services/dashboardService';
import type { DashboardOverview } from '../../types/dashboard';

interface Result {
  key: string;
  data: DashboardOverview | null;
  error: DataError | null;
}

/**
 * 대시보드 조회. 요청 키(기간·단위·새로고침)가 바뀌면 다시 조회하며,
 * 응답 전까지는 직전 데이터를 유지(loading=true)합니다.
 */
export function useDashboard(range: PeriodRange | null, bucket: Bucket, reloadKey: number) {
  const fromMs = range?.from.getTime();
  const toMs = range?.to.getTime();
  const key = `${fromMs}|${toMs}|${bucket}|${reloadKey}`;
  const [result, setResult] = useState<Result>({ key: '', data: null, error: null });

  useEffect(() => {
    if (fromMs == null || toMs == null) return;
    let cancelled = false;
    fetchDashboardOverview({ from: new Date(fromMs), to: new Date(toMs) }, bucket)
      .then((data) => {
        if (!cancelled) setResult({ key, data, error: null });
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setResult((prev) => ({ key, data: prev.data, error: err instanceof DataError ? err : toDataError(err) }));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [fromMs, toMs, bucket, key]);

  const waiting = fromMs != null && result.key !== key;
  return { data: result.data, loading: waiting, error: waiting ? null : result.error };
}
