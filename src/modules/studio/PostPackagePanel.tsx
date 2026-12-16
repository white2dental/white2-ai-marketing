import { useEffect, useState } from 'react';
import { Panel } from '../../components/ui/Panel';
import { downloadBlob, safeName } from '../../lib/studio/export';
import * as pkg from '../../lib/studio/postPackage';
import type { RenderAssets } from '../../lib/studio/render';
import type { StudioDetail } from '../../lib/studio/types';
import { fetchPlanLinks } from '../../services/studioService';

export function PostPackagePanel({ d, assets }: { d: StudioDetail; assets: RenderAssets }) {
  const [links, setLinks] = useState<Record<string, pkg.PlanLink> | null>(null);
  const [emb, setEmb] = useState<[string, Record<string, string>] | null>(null);
  const [notice, setNotice] = useState('');
  const cur = d.versions.find((v) => v.id === d.content.current_version_id);
  const plan = (d.publish_plans ?? []).find((p) => p.status === 'draft');
  const need = cur ? pkg.requiredAssetIds(cur.body).filter((id) => !assets.isMock(id)) : [];
  const key = need.map((id) => assets.url(id)).join('|');

  useEffect(() => void fetchPlanLinks(d.content.id).then(setLinks, () => setLinks(null)), [d]);
  useEffect(() => {
    let alive = true;
    Promise.all(need.map(async (id) => [id, await pkg.embedAsset(assets.url(id))])).then(
      (e) => alive && setEmb([key, Object.fromEntries(e)]), () => alive && setEmb(null));
    return () => void (alive = false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  if (!cur || !plan) return <Panel title="게시용 패키지">발행 준비 없음</Panel>;
  const link = links?.[plan.id];
  const post = pkg.postData(plan, link);
  const embedded = emb?.[0] === key ? emb[1] : null;
  const order = pkg.orderedPages(post.page_order, cur.body.pages.length);
  const gate = pkg.packageGate(d, plan, link, !!embedded);
  const sfx = gate.final ? '' : '_draft';
  const base = `${safeName(d.content.title)}_v${cur.version_no}_${post.channel}`;
  const files = (order ?? []).map((p, k) => pkg.packageFileName(base, k, p, gate.final));
  const text = pkg.postText(post);
  const zip = () => {
    const note = { name: `${base}_post${sfx}.txt`, text: pkg.packageNote(d, post, gate, files) };
    pkg.buildPackageZip(cur.body, order!, files, note, embedded!, assets.isMock, !gate.final).then(
      (z) => (downloadBlob(z, `${base}${sfx}.zip`), setNotice('ZIP 받음')),
      (e: Error) => setNotice(`실패(파일 없음): ${e.message}`));
  };

  return (
    <Panel title="게시용 패키지" subtitle="수동 게시용(자동 게시 미연동)">
      <div className={`alert ${gate.final ? 'alert-success' : 'alert-warning'}`} role="status">
        {gate.final ? `최종본 · 승인된 v${cur.version_no}` : `내부 초안 — 외부 게시 금지 (${gate.reasons.join(', ')})`}
      </div>
      {notice && <div className="alert alert-info">{notice}</div>}
      <div>{post.channel} · 계정 {post.account_ref ?? '-'} · 예정 {post.scheduled_at ?? '-'}</div>
      <ol aria-label="게시 이미지 순서">{files.map((f) => <li key={f}>{f}</li>)}</ol>
      <textarea readOnly rows={6} value={text} aria-label="게시 텍스트" />
      <div className="row-gap">
        <button className="btn" onClick={() => void navigator.clipboard.writeText(text)}>텍스트 복사</button>
        <button className="btn btn-primary" disabled={!embedded || !order} onClick={zip}>ZIP 받기(PNG {files.length}장+TXT)</button>
      </div>
    </Panel>
  );
}
