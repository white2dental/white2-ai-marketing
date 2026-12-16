import { useEffect, useState } from 'react';
import { Panel } from '../../components/ui/Panel';
import { downloadBlob, safeName } from '../../lib/studio/export';
import * as pkg from '../../lib/studio/postPackage';
import type { RenderAssets } from '../../lib/studio/render';
import type { PublishPlan, StudioDetail, StudioVersion } from '../../lib/studio/types';
import { fetchPlanLinks } from '../../services/studioService';

export function PostPackagePanel({ d, assets }: { d: StudioDetail; assets: RenderAssets }) {
  const [links, setLinks] = useState<Record<string, pkg.PlanLink> | null>();
  const cur = d.versions.find((v) => v.id === d.content.current_version_id);
  const plan = d.publish_plans?.find((p) => p.status === 'draft');
  useEffect(() => void fetchPlanLinks(d.content.id).then(setLinks, () => setLinks(null)), [d]);
  if (!cur || !plan) return <Panel title="게시용 패키지">발행 준비 없음</Panel>;
  const urls = pkg.requiredAssetIds(cur.body).filter((id) => !assets.isMock(id)).map(assets.url);
  const link = links?.[plan.id];
  const loading = links === undefined || !urls.every(Boolean);
  // 승인본·스냅샷·원본 변경 시 다시 마운트 = 검증 무효
  return <Body key={JSON.stringify([d, link, urls, loading])} {...{ d, cur, plan, link, assets, loading }} />;
}

function Body({ d, cur, plan, link, assets, loading }: { d: StudioDetail; cur: StudioVersion; plan: PublishPlan; link?: pkg.PlanLink; assets: RenderAssets; loading: boolean }) {
  const [built, setBuilt] = useState<Blob | Error>();
  const post = pkg.postData(plan, link);
  const order = pkg.orderedPages(post.page_order, cur.body.pages.length);
  const gate = pkg.packageGate(d, plan, link);
  const sfx = gate.final ? '' : '_draft';
  const base = `${safeName(d.content.title)}_v${cur.version_no}_${post.channel}`;
  const files = (order ?? []).map((p, k) => pkg.packageFileName(base, k, p, gate.final));
  const text = pkg.postText(post);
  useEffect(() => {
    if (loading || !order) return;
    const note = { name: `${base}_post${sfx}.txt`, text: pkg.packageNote(d, post, gate, files) };
    pkg.buildPackageZip(cur.body, order, files, note, assets, !gate.final).then(setBuilt, setBuilt);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const zip = built instanceof Blob ? built : null;
  const pending = loading || (!built && !!order);
  const final = gate.final && !!zip; // PNG 검증까지 통과해야 최종본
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
        <button className="btn btn-primary" disabled={!zip} onClick={() => zip && downloadBlob(zip, `${base}${sfx}.zip`)}>ZIP 받기(PNG {files.length}장+TXT)</button>
      </div>
    </Panel>
  );
}
