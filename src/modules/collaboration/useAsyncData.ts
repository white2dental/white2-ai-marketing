import { useCallback, useEffect, useState } from 'react';
import { DataError, toDataError } from '../../services/errors';

/**
 * 비동기 조회 + 새로고침. 이전 데이터는 새로고침 중에도 유지(깜빡임 방지).
 * loader 는 호출부에서 useCallback 으로 고정해 전달합니다(조건이 바뀔 때만 재조회).
 */
export function useAsyncData<T>(load: () => Promise<T>) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<DataError | null>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let alive = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLoading(true);
    load()
      .then((d) => {
        if (!alive) return;
        setData(d);
        setError(null);
      })
      .catch((e: unknown) => {
        if (alive) setError(e instanceof DataError ? e : toDataError(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [load, tick]);

  const reload = useCallback(() => {
    // 다시 읽기 시작하기 전의 틈에도 loading 으로 보이게 한다
    setLoading(true);
    setTick((t) => t + 1);
  }, []);
  return { data, error, loading, reload };
}
