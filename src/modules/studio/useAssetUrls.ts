import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RenderAssets } from '../../lib/studio/render';
import type { StudioAsset } from '../../lib/studio/types';
import { assetBlobUrl } from '../../services/studioService';

export interface AssetUrls extends RenderAssets {
  failed: (assetId: string) => boolean;
  /** 주소를 버리고 파일을 다시 받는다 */
  retry: (assetId: string) => void;
}

/**
 * 비공개 저장소 자산을 blob: URL 로 불러온다(외부 주소 미사용). 화면을 떠나면 해제.
 * 자산이 추가돼도 이미 받은 주소는 유지한다(편집 중 미리보기가 끊기지 않도록).
 */
export function useAssetUrls(assets: StudioAsset[]): AssetUrls {
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [failed, setFailed] = useState<Record<string, boolean>>({});
  const [tick, setTick] = useState(0);
  const made = useRef(new Map<string, string>());
  const key = assets.map((a) => a.id).join(',');

  useEffect(() => {
    let alive = true;
    const have = made.current;
    for (const [id, u] of have) {
      if (assets.some((a) => a.id === id)) continue;
      URL.revokeObjectURL(u);
      have.delete(id);
    }
    (async () => {
      for (const a of assets) {
        if (!alive) return;
        if (!a.storage_path || a.is_mock || have.has(a.id)) continue;
        try {
          const u = await assetBlobUrl(a.storage_path);
          if (!alive) return URL.revokeObjectURL(u);
          have.set(a.id, u);
          setUrls((prev) => ({ ...prev, [a.id]: u }));
          setFailed((prev) => ({ ...prev, [a.id]: false }));
        } catch {
          if (alive) setFailed((prev) => ({ ...prev, [a.id]: true }));
        }
      }
    })();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, tick]);

  useEffect(() => {
    const have = made.current;
    return () => {
      have.forEach((u) => URL.revokeObjectURL(u));
      have.clear();
    };
  }, []);

  const retry = useCallback((id: string) => {
    const old = made.current.get(id);
    if (old) URL.revokeObjectURL(old);
    made.current.delete(id);
    setUrls((prev) => Object.fromEntries(Object.entries(prev).filter(([k]) => k !== id)));
    setFailed((prev) => ({ ...prev, [id]: false }));
    setTick((t) => t + 1);
  }, []);

  return useMemo(() => {
    const mock = new Set(assets.filter((a) => a.is_mock).map((a) => a.id));
    return { url: (id: string) => urls[id] ?? null, isMock: (id: string) => mock.has(id), failed: (id: string) => failed[id] ?? false, retry };
  }, [urls, failed, assets, retry]);
}
