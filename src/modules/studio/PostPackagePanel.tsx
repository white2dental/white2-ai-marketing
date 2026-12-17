import { useCallback, useEffect, useRef, useState } from 'react';
import { Panel } from '../../components/ui/Panel';
import { downloadBlob, safeName } from '../../lib/studio/export';
import * as pkg from '../../lib/studio/postPackage';
import type { PublishPlan, StudioDetail, StudioVersion } from '../../lib/studio/types';
import { downloadAsset, fetchPlanLinks } from '../../services/studioService';

export function PostPackagePanel({ d }: { d: StudioDetail }) {
  type L = Record<string, pkg.PlanLink> | null | undefined;
  const [st, setSt] = useState<{ d: StudioDetail; n: number; links: L }>({ d, n: 0, links: undefined });
  const seq = useRef(0);
  // 재조회 시작 즉시 무효화(로딩), 가장 최근 요청의 응답만 적용
  const load = useCallback(() => {
    const n = ++seq.current, set = (links: L) => n === seq.current && setSt({ d, n, links });
    set(undefined);
    fetchPlanLinks(d.content.id).then(set, () => set(null));
  }, [d]);
  useEffect(load, [load]);
  const cur = d.versions.find((v) => v.id === d.content.current_version_id);
  const plan = d.publish_plans?.find((p) => p.status === 'draft');
  if (!cur || !plan) return <Panel title="게시용 패키지">발행 준비 없음</Panel>;
  const links = st.d === d ? st.links : undefined;
  const loading = links === undefined;
  return <Body key={`${st.n}:${loading}`} {...{ d, cur, plan, link: links?.[plan.id], loading, reload: load }} />;
}

function Body({ d, cur, plan, link, loading, reload }: { d: StudioDetail; cur: StudioVersion; plan: PublishPlan; link?: pkg.PlanLink; loading: boolean; reload: () => void }) {
  const [built, setBuilt] = useState<Blob | Error>();
  const post = pkg.postData(plan, link), text = pkg.postText(post);
  const order = pkg.orderedPages(post.page_order, cur.body.pages.length) ?? [];
  const gate = pkg.packageGate(d, plan, link), ok = gate.final && !loading; // ZIP 은 최종본 후보만(초안은 기존 내보내기)
  const base = `${safeName(d.content.title)}_v${cur.version_no}_${post.channel}`;
  const files = order.map((p, k) => `${base}_${String(k + 1).padStart(2, '0')}_p${p + 1}.png`);
  // 매번 저장소에서 새로 받아 승인 지문 대조 → 그 바이트로만 PNG
  const run = async () =>
    pkg.buildPackageZip(cur.body, order, files, { name: `${base}_post.txt`, text: pkg.packageNote(d, post, files) }, await pkg.verifiedAssets(cur.body, link?.assets, downloadAsset));
  useEffect(() => void (ok && run().then(setBuilt, setBuilt)), []); // eslint-disable-line react-hooks/exhaustive-deps
  const exportZip = () => {
    setBuilt(undefined); // 내보내기 직전 재검증, 그동안 해제
    run().then((z) => (setBuilt(z), downloadBlob(z, `${base}.zip`)), setBuilt);
  };
  const final = ok && built instanceof Blob, pending = loading || (ok && !built);
  const why = [...gate.reasons, built instanceof Error ? `PNG 검증 실패: ${built.message}` : ''].filter(Boolean).join(', ');

  return (
    <Panel title="게시용 패키지" subtitle="수동 게시용(자동 게시 미연동)">
      <div className={`alert alert-${final ? 'success' : pending ? 'info' : 'warning'}`} role="status">
        {final ? `최종본 · 승인된 v${cur.version_no} (PNG 반영 확인)` : pending ? '검증 중 — 최종본 아님(게시 금지)' : `내부 초안 — 외부 게시 금지 (${why})`}
      </div>
      <div>{post.channel} · 계정 {post.account_ref ?? '-'} · 예정 {post.scheduled_at ?? '-'}</div>
      <ol>{files.map((f) => <li key={f}>{f}</li>)}</ol>
      <textarea readOnly rows={6} value={text} aria-label="게시 텍스트" />
      <div className="row-gap">
        <button className="btn" disabled={pending} onClick={() => void navigator.clipboard.writeText(final ? text : `[내부 초안 — 외부 게시 금지]\n${text}`)}>
          {final ? '' : '초안 '}텍스트 복사
        </button>
        <button className="btn btn-primary" disabled={!final} onClick={exportZip}>ZIP 받기(PNG {files.length}장+TXT)</button>
        <button className="btn" onClick={reload}>다시 확인</button>
      </div>
    </Panel>
  );
}
