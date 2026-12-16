import { useEffect, useState } from 'react';
import { Panel } from '../../components/ui/Panel';
import { downloadBlob, rasterize, safeName } from '../../lib/studio/export';
import { CHANNEL_LABELS } from '../../lib/studio/formats';
import * as pkg from '../../lib/studio/postPackage';
import { renderPage, withDraftMark, type RenderAssets } from '../../lib/studio/render';
import type { StudioDetail } from '../../lib/studio/types';
import { fetchPlanLinks } from '../../services/studioService';
import { PagePreview } from './Preview';

/** 게시용 패키지(ZIP 1개 또는 파일별). 외부 전송 없음 */
export function PostPackagePanel({ d, assets }: { d: StudioDetail; assets: RenderAssets }) {
  const plans = (d.publish_plans ?? []).filter((p) => p.status === 'draft');
  const [planId, setPlanId] = useState('');
  const [links, setLinks] = useState<Record<string, pkg.PlanLink> | null>(null);
  const [loaded, setLoaded] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const cur = d.versions.find((v) => v.id === d.content.current_version_id) ?? null;
  const plan = plans.find((p) => p.id === planId) ?? plans[0] ?? null;
  const need = cur ? pkg.requiredAssetIds(cur.body).filter((id) => !assets.isMock(id)) : [];
  const urlKey = need.map((id) => assets.url(id) ?? '-').join('|');

  useEffect(() => {
    let alive = true;
    fetchPlanLinks(d.content.id).then((l) => alive && setLinks(l), () => alive && setLinks(null));
    return () => void (alive = false);
  }, [d]);
  useEffect(() => {
    // 원본이 브라우저에서 디코딩되는지
    let alive = true;
    (async () => {
      for (const id of need) await createImageBitmap(await (await fetch(assets.url(id) ?? 'about:invalid')).blob());
      if (alive) setLoaded(urlKey);
    })().catch(() => undefined);
    return () => void (alive = false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [urlKey]);

  if (!cur || !plan) return <Panel title="게시용 패키지"><div className="muted">발행 준비를 먼저 저장하십시오.</div></Panel>;
  const doc = cur.body;
  const { width: W, height: H } = doc.format;
  const order = pkg.orderedPages(plan.page_order, doc.pages.length);
  const gate = pkg.packageGate(d, plan, links?.[plan.id], loaded === urlKey);
  const base = `${safeName(d.content.title)}_v${cur.version_no}_${plan.channel}`;
  const files = (order ?? []).map((pi, pos) => pkg.packageFileName(base, pos, pi, gate.final));
  const text = pkg.postText(plan);
  const noteName = `${base}_post${gate.final ? '' : '_draft'}.txt`;
  const note = () => new Blob([pkg.packageNote(d, plan, gate, files)], { type: 'text/plain;charset=utf-8' });
  const png = (k: number) => {
    const s = renderPage(doc, order![k], assets).svg;
    if (pkg.hasPlaceholder(s)) throw new Error('원본 이미지가 렌더에 반영되지 않음');
    return rasterize(gate.final ? s : withDraftMark(s, W, H), W, H, 'image/png');
  };
  const run = (done: string, f: () => Promise<void>) => {
    setBusy(true);
    setNotice(null);
    f().then(() => setNotice(done), (e: Error) => setNotice(`실패: ${e.message}`)).finally(() => setBusy(false));
  };
  const bytes = async (b: Blob) => new Uint8Array(await b.arrayBuffer());
  const zip = async () => {
    const e = [];
    for (let k = 0; k < files.length; k++) e.push({ name: files[k], data: await bytes(await png(k)) });
    e.push({ name: noteName, data: await bytes(note()) });
    downloadBlob(new Blob([pkg.zipStore(e) as BlobPart]), `${base}${gate.final ? '' : '_draft'}.zip`);
  };

  return (
    <Panel title="게시용 패키지" subtitle="채널 앱에서 직접 게시(자동 게시 미연동)">
      <div className={`alert ${gate.final ? 'alert-success' : 'alert-warning'}`} role="status">
        {gate.final ? <>최종본 · 승인된 v{cur.version_no} · 수동 게시 가능</> : <>내부 초안 — 외부 게시 금지 ({gate.reasons.join(', ')}). 이미지에 "검수용 초안" 표시</>}
      </div>
      {notice && <div className="alert alert-info">{notice}</div>}
      <select aria-label="발행 준비" value={plan.id} onChange={(e) => setPlanId(e.target.value)}>
        {plans.map((p) => <option key={p.id} value={p.id}>{CHANNEL_LABELS[p.channel]} · {p.caption.slice(0, 20)}</option>)}
      </select>
      {!order ? (
        <div className="alert alert-error">게시 순서({plan.page_order.join(',')})가 {doc.pages.length}장과 맞지 않아 내보낼 수 없습니다.</div>
      ) : (
        <>
          <div>{CHANNEL_LABELS[plan.channel]} · {plan.account_ref ?? '-'} · 순서 {order.map((i) => i + 1).join('→')}</div>
          <ol className="chip-list" aria-label="게시 이미지 순서">
            {order.map((pi, k) => (
              <li key={k} className="small">
                <PagePreview doc={doc} index={pi} assets={assets} maxWidth={140} />
                <button className="btn btn-sm" disabled={busy} onClick={() => run(files[k], async () => downloadBlob(await png(k), files[k]))}>{files[k]}</button>
              </li>
            ))}
          </ol>
          <textarea readOnly rows={6} value={text} aria-label="게시 텍스트" onFocus={(e) => e.currentTarget.select()} />
          <div className="row-gap">
            <button className="btn" disabled={busy} onClick={() => run('복사함', () => navigator.clipboard.writeText(text))}>텍스트 복사</button>
            <button className="btn" disabled={busy} onClick={() => run(noteName, async () => downloadBlob(note(), noteName))}>게시 정보 TXT</button>
            <button className="btn btn-primary" disabled={busy} onClick={() => run(`ZIP 1개(이미지 ${files.length}장 + TXT) 받음`, zip)}>ZIP 한 번에(이미지 {files.length}장 + TXT)</button>
          </div>
        </>
      )}
    </Panel>
  );
}
