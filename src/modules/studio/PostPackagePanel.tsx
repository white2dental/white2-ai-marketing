import { useCallback, useEffect, useRef, useState } from 'react';
import { Panel } from '../../components/ui/Panel';
import { downloadBlob } from '../../lib/studio/export';
import { derive, packageZip, type PlanLink } from '../../lib/studio/postPackage';
import type { StudioDetail } from '../../lib/studio/types';
import { downloadAsset, fetchPlanLinks } from '../../services/studioService';

export function PostPackagePanel({ d }: { d: StudioDetail }) {
  const [st, setSt] = useState<{ d?: StudioDetail; links?: Record<string, PlanLink> | null; built?: Blob | Error }>({});
  const seq = useRef(0);
  // 열기·다시 확인·ZIP 마다 즉시 해제 → 스냅샷 재조회·원본 재검증, 최신 실행만 적용
  const run = useCallback(async (zip?: boolean) => {
    const n = ++seq.current, live = () => n === seq.current;
    const links = await fetchPlanLinks(d.content.id).catch(() => null), x = derive(d, links);
    const built = !live() || x.reasons.length ? undefined : await packageZip(x, downloadAsset).catch((e: Error) => e);
    if (!live()) return;
    setSt({ d, links, built });
    if (zip && built instanceof Blob) downloadBlob(built, `${x.base}.zip`);
  }, [d]);
  useEffect(() => void run(), [run]);
  const again = (zip?: boolean) => (setSt({}), void run(zip));
  const done = st.d === d, x = derive(d, done ? st.links : undefined), final = done && st.built instanceof Blob;
  const why = [...x.reasons, st.built instanceof Error ? `PNG 검증 실패: ${st.built.message}` : ''].filter(Boolean).join(', ');

  return (
    <Panel title="게시용 패키지" subtitle="수동 게시용(자동 게시 미연동)">
      <div className={`alert alert-${final ? 'success' : done ? 'warning' : 'info'}`} role="status">
        {final ? `최종본 · 승인된 v${x.cur?.version_no} (PNG 반영 확인)` : done ? `내부 초안 — 외부 게시 금지 (${why})` : '검증 중 — 최종본 아님(게시 금지)'}
      </div>
      <div className="row-gap">
        <button className="btn btn-primary" disabled={!final} onClick={() => again(true)}>ZIP 받기(PNG {x.order.length}장+TXT)</button>
        <button className="btn" onClick={() => again()}>다시 확인</button>
      </div>
    </Panel>
  );
}
