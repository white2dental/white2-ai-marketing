import { useCallback, useEffect, useRef, useState } from 'react';
import { Panel } from '../../components/ui/Panel';
import { downloadBlob } from '../../lib/studio/export';
import { derive, packageZip } from '../../lib/studio/postPackage';
import type { StudioDetail } from '../../lib/studio/types';
import { downloadAsset, fetchPlanLinks, getStudio } from '../../services/studioService';

export function PostPackagePanel({ d }: { d: StudioDetail }) {
  const [st, setSt] = useState<{ d?: StudioDetail; x?: ReturnType<typeof derive>; built?: Blob | Error }>({});
  const seq = useRef(0);
  const run = useCallback(async (zip?: boolean) => {
    const n = ++seq.current, live = () => n === seq.current, id = d.content.id;
    const check = () => fetchPlanLinks(id).then(async (l) => derive(await getStudio(id), l, d.content.current_version_id)).catch(() => derive(d, null));
    const x = await check();
    const built = !live() || x.reasons.length ? undefined : await packageZip(x, downloadAsset).catch((e: Error) => e);
    const y = zip && built instanceof Blob && live() ? await check() : x;
    if (!live()) return;
    const ok = y.key === x.key && !y.reasons.length;
    setSt({ d, x: ok || y.reasons.length ? y : { ...y, reasons: ['확인 중 상태 변경'] }, built: ok ? built : undefined });
    if (zip && ok && built instanceof Blob) downloadBlob(built, `${x.base}.zip`);
  }, [d]);
  useEffect(() => (void run(), () => void ++seq.current), [run]);
  const again = (zip?: boolean) => (setSt({}), void run(zip));
  const done = st.d === d, x = (done && st.x) || derive(d, undefined), final = done && st.built instanceof Blob;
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
