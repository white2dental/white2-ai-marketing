import { useState } from 'react';
import { Badge } from '../../components/ui/Badge';
import { Panel } from '../../components/ui/Panel';
import { downloadBlob, rasterize, safeName } from '../../lib/studio/export';
import { CHANNEL_LABELS } from '../../lib/studio/formats';
import { orderedPages, packageFileName, packageGate, packageNote, postText } from '../../lib/studio/postPackage';
import { renderPage, withDraftMark, type RenderAssets } from '../../lib/studio/render';
import type { StudioDetail } from '../../lib/studio/types';
import { PagePreview } from './Preview';

/**
 * 게시용 패키지: 발행 준비(채널·문구·해시태그·순서) + 현 버전 이미지를 순서대로 내려받기·복사.
 * 외부 전송·자동 게시 없음. 최종본 조건이 하나라도 빠지면 "내부 초안"(검수용 초안 표시 포함).
 */
export function PostPackagePanel({ d, assets }: { d: StudioDetail; assets: RenderAssets }) {
  const plans = (d.publish_plans ?? []).filter((p) => p.status === 'draft');
  const [planId, setPlanId] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const current = d.versions.find((v) => v.id === d.content.current_version_id) ?? null;
  const plan = plans.find((p) => p.id === planId) ?? plans[0] ?? null;
  if (!current || !plan) {
    return <Panel title="게시용 패키지"><div className="muted">저장된 발행 준비가 없습니다. 위 "발행 준비"에서 채널·문구·순서를 먼저 저장하십시오.</div></Panel>;
  }
  const gate = packageGate(d);
  const doc = current.body;
  const order = orderedPages(plan.page_order, doc.pages.length);
  const base = `${safeName(d.content.title)}_v${current.version_no}_${plan.channel}`;
  const files = order.map((pi, pos) => packageFileName(base, pos, pi, gate.final));
  const text = postText(plan);
  const svgOf = (i: number) => {
    const s = renderPage(doc, i, assets).svg;
    return gate.final ? s : withDraftMark(s, doc.format.width, doc.format.height);
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setNotice('게시 텍스트를 복사했습니다.');
    } catch {
      setNotice('복사 실패: 아래 텍스트를 직접 선택해 복사하십시오.');
    }
  };
  const downloadAll = async () => {
    setBusy(true);
    setNotice(null);
    try {
      for (let k = 0; k < order.length; k++) {
        downloadBlob(await rasterize(svgOf(order[k]), doc.format.width, doc.format.height, 'image/png'), files[k]);
      }
      downloadBlob(new Blob([packageNote(d, plan, gate, files)], { type: 'text/plain;charset=utf-8' }), `${base}_${gate.final ? 'post' : 'post_draft'}.txt`);
      setNotice(`이미지 ${files.length}장과 게시 정보 텍스트를 내려받았습니다(브라우저가 여러 파일 내려받기를 물으면 허용).`);
    } catch (e) {
      setNotice(`내려받기 실패: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel title="게시용 패키지" subtitle="이미지(게시 순서)와 게시 텍스트를 내려받아 각 채널 앱에서 직접 올립니다. 자동 게시: 미연동">
      <div className={`alert ${gate.final ? 'alert-success' : 'alert-warning'}`} role="status">
        {gate.final ? <>최종본 · 승인된 v{current.version_no} · 수동 게시 가능</> : <>내부 초안 — 외부 게시 금지 ({gate.reasons.join(', ')}). 이미지에 "검수용 초안" 표시 포함</>}
      </div>
      {notice && <div className="alert alert-info">{notice}</div>}
      {plans.length > 1 && (
        <label>발행 준비 선택
          <select value={plan.id} onChange={(e) => setPlanId(e.target.value)}>
            {plans.map((p) => <option key={p.id} value={p.id}>{CHANNEL_LABELS[p.channel]} · {p.account_ref ?? '계정 미지정'} · {p.caption.slice(0, 20)}</option>)}
          </select>
        </label>
      )}
      <div className="row-gap">
        <Badge tone={gate.final ? 'good' : 'warning'}>{gate.final ? '최종본' : '내부 초안'}</Badge>
        <span>{CHANNEL_LABELS[plan.channel]} · 계정(표시용) {plan.account_ref ?? '-'} · 이미지 {order.length}장 · 순서 {order.map((i) => i + 1).join(' → ')}</span>
      </div>
      <ol className="chip-list" aria-label="게시 이미지 순서">
        {order.map((pi, pos) => (
          <li key={pos} className="small">
            <div>{pos + 1}번째 · {pi + 1}p</div>
            <PagePreview doc={doc} index={pi} assets={assets} maxWidth={140} />
          </li>
        ))}
      </ol>
      <label className="span-2">게시 텍스트(문구 · 행동 유도 · 링크 · 해시태그)
        <textarea readOnly rows={6} value={text} aria-label="게시 텍스트" onFocus={(e) => e.currentTarget.select()} />
      </label>
      <div className="row-gap">
        <button className="btn" disabled={busy} onClick={() => void copy()}>게시 텍스트 복사</button>
        <button className="btn btn-primary" disabled={busy} onClick={() => void downloadAll()}>이미지 {order.length}장 + 게시 정보 내려받기(PNG·TXT)</button>
      </div>
    </Panel>
  );
}
