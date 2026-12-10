import { useEffect, useMemo, useState } from 'react';
import type { RenderAssets } from '../../lib/studio/render';
import type { StudioAsset } from '../../lib/studio/types';
import { assetBlobUrl } from '../../services/studioService';

/** 비공개 저장소 자산을 blob: URL 로 불러온다(외부 주소 미사용). 화면을 떠나면 해제 */
export function useAssetUrls(assets: StudioAsset[]): RenderAssets {
  const [urls, setUrls] = useState<Record<string, string>>({});
  const key = assets.map((a) => a.id).join(',');
  useEffect(() => {
    let alive = true;
    const created: string[] = [];
    (async () => {
      for (const a of assets) {
        if (!a.storage_path || a.is_mock) continue;
        try {
          const u = await assetBlobUrl(a.storage_path);
          created.push(u);
          if (alive) setUrls((prev) => ({ ...prev, [a.id]: u }));
        } catch {
          /* 미리보기 자리표시 유지 */
        }
      }
    })();
    return () => {
      alive = false;
      created.forEach((u) => URL.revokeObjectURL(u));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return useMemo(() => {
    const mock = new Set(assets.filter((a) => a.is_mock).map((a) => a.id));
    return { url: (id: string) => urls[id] ?? null, isMock: (id: string) => mock.has(id) };
  }, [urls, assets]);
}
