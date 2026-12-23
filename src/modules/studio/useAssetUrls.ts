import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RenderAssets } from '../../lib/studio/render';
import type { StudioAsset } from '../../lib/studio/types';
import { assetBlobUrl } from '../../services/studioService';

export type AssetLoad = 'loading' | 'ready' | 'failed';
export interface AssetUrls extends RenderAssets {
  /** ready = 내려받기와 이미지 디코딩까지 끝남. failed = 둘 중 하나가 실패 */
  load: (assetId: string) => AssetLoad;
  /** 파일을 다시 받는다 */
  retry: (assetId: string) => void;
}
/** url 이 null 이면 실패 */
type Entry = { path: string; url: string | null };

async function decodedUrl(path: string): Promise<string> {
  const url = await assetBlobUrl(path);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return url;
  } catch (e) {
    URL.revokeObjectURL(url);
    throw e;
  }
}

/**
 * 비공개 저장소 자산을 blob: URL 로 불러온다(외부 주소 미사용). 화면을 떠나면 해제.
 * 자산이 추가돼도 이미 받은 주소는 유지하고, 자산이 없어지거나 파일 경로가 바뀌면 옛 주소를 버린다.
 */
export function useAssetUrls(assets: StudioAsset[]): AssetUrls {
  const [entries, setEntries] = useState<Record<string, Entry>>({});
  const [tick, setTick] = useState(0);
  const made = useRef(new Map<string, { path: string; url: string }>());
  const key = JSON.stringify(assets.map((a) => [a.id, a.storage_path]));

  useEffect(() => {
    let alive = true;
    const have = made.current;
    const current = (id: string, path: string) => assets.some((a) => a.id === id && a.storage_path === path);
    for (const [id, e] of have) {
      if (current(id, e.path)) continue;
      URL.revokeObjectURL(e.url);
      have.delete(id);
    }
    (async () => {
      setEntries((prev) => Object.fromEntries(Object.entries(prev).filter(([id, e]) => current(id, e.path))));
      for (const a of assets) {
        if (!alive) return;
        const path = a.storage_path;
        if (!path || a.is_mock || have.has(a.id)) continue;
        const url = await decodedUrl(path).catch(() => null);
        if (!alive) {
          if (url) URL.revokeObjectURL(url);
          return;
        }
        if (url) have.set(a.id, { path, url });
        setEntries((prev) => ({ ...prev, [a.id]: { path, url } }));
      }
    })();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, tick]);

  useEffect(() => {
    const have = made.current;
    return () => {
      have.forEach((e) => URL.revokeObjectURL(e.url));
      have.clear();
    };
  }, []);

  const retry = useCallback((id: string) => {
    setEntries((prev) => Object.fromEntries(Object.entries(prev).filter(([k, e]) => k !== id || e.url)));
    setTick((t) => t + 1);
  }, []);

  return useMemo(() => {
    const byId = new Map(assets.map((a) => [a.id, a]));
    // 경로가 다른 옛 항목은 쓰지 않는다
    const entry = (id: string) => (entries[id]?.path === byId.get(id)?.storage_path ? entries[id] : undefined);
    return {
      url: (id: string) => entry(id)?.url ?? null,
      isMock: (id: string) => byId.get(id)?.is_mock ?? false,
      load: (id: string) => { const e = entry(id); return !e ? 'loading' : e.url ? 'ready' : 'failed'; },
      retry,
    };
  }, [entries, assets, retry]);
}
