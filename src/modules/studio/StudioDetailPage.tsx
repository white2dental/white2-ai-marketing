import { useCallback, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { hasMinRole, useAuth } from '../../auth/AuthContext';
import { Badge } from '../../components/ui/Badge';
import { Panel } from '../../components/ui/Panel';
import { fmtDateTime } from '../../lib/format';
import { ROLE_RANK } from '../../lib/labels';
import { downloadBlob, rasterize, safeName, svgBlob } from '../../lib/studio/export';
import { CHANNEL_LABELS, DELIVERABLE_LABELS, DELIVERY_LABELS, NEXT_STAGE, PREV_STAGE, STAGES, STAGE_LABELS, fmtFormat } from '../../lib/studio/formats';
import { LINT_LABELS } from '../../lib/studio/lint';
import { newDoc, renderPage, withDraftMark, type RenderAssets } from '../../lib/studio/render';
import type { StudioDetail, StudioVersion } from '../../lib/studio/types';
import { getStudio, restoreVersion, setStage, updatePlan } from '../../services/studioService';
import { DataError, toDataError } from '../../services/errors';
import { useAsyncData } from '../collaboration/useAsyncData';
import { AssetsPanel } from './AssetsPanel';
import { Editor } from './Editor';
import { IngestTestPanel } from './IngestTestPanel';
import { PagePreview } from './Preview';
import { useAssetUrls } from './useAssetUrls';
import { PostPackagePanel } from './PostPackagePanel';
import { PublishPanel } from './PublishPanel';
import { ReviewPanel } from './ReviewPanel';
import { diffDocs, stageTone } from './studioLogic';

type Tab = 'brief' | 'production' | 'compare' | 'review' | 'history';
const TAB_LABELS: Record<Tab, string> = { brief: '의뢰·기획', production: '제작·미리보기', compare: '버전 비교', review: '검수·승인', history: '이력' };

export function StudioDetailPage() {
  const { contentId = '' } = useParams();
  const load = useCallback(() => getStudio(contentId), [contentId]);
  const q = useAsyncData(load);
  const [tab, setTab] = useState<Tab>('production');

  if (q.error) return <div className="page"><div className="alert alert-error" role="alert">{q.error.message}</div><Link to="/content-studio">← 목록</Link></div>;
  if (!q.data) return <div className="loading">불러오는 중…</div>;
  return <Detail d={q.data} reload={q.reload} tab={tab} setTab={setTab} />;
}

function Detail({ d, reload, tab, setTab }: { d: StudioDetail; reload: () => void; tab: Tab; setTab: (t: Tab) => void }) {
  const { profile } = useAuth();
  const canEdit = hasMinRole(profile, ROLE_RANK.editor);
  const canAdmin = hasMinRole(profile, ROLE_RANK.admin);
  const b = d.brief;
  const renderAssets = useAssetUrls(d.assets);
  const current = d.versions.find((v) => v.id === d.content.current_version_id) ?? null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DataError | null>(null);
  const closed = ['approved', 'rejected', 'cancelled'].includes(b.stage);
  const assetsOpen = !closed && b.stage !== 'withdrawn';

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      reload();
    } catch (e) {
      setError(e instanceof DataError ? e : toDataError(e));
    } finally {
      setBusy(false);
    }
  };
  const next = NEXT_STAGE[b.stage];
  const prev = PREV_STAGE[b.stage];

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <div className="muted small"><Link to="/content-studio">Content Studio</Link> / {DELIVERABLE_LABELS[b.deliverable]}</div>
          <h1>{d.content.title}</h1>
          <p className="muted">{b.brand}{b.branch ? ` · ${b.branch}` : ''} · {CHANNEL_LABELS[b.channel]} · {b.formats.map(fmtFormat).join(', ')}{b.deliverable === 'card_news' ? ` · ${b.page_count}페이지` : ''}</p>
        </div>
        <div className="row-gap">
          {b.task_id && <Link className="btn" to={`/collaboration/${b.task_id}`}>공동 작업실 작업</Link>}
          <button className="btn" onClick={reload}>새로고침</button>
        </div>
      </div>

      <ol className="studio-stepper" aria-label="제작 단계">
        {STAGES.map((s) => (
          <li key={s} className={s === b.stage ? 'is-current' : STAGES.indexOf(s) < STAGES.indexOf(b.stage) ? 'is-done' : ''}>{STAGE_LABELS[s]}</li>
        ))}
        {(b.stage === 'rejected' || b.stage === 'cancelled' || b.stage === 'withdrawn') && <li className="is-current">{STAGE_LABELS[b.stage]}</li>}
      </ol>

      {error && <div className="alert alert-error" role="alert">{error.message}</div>}
      {canEdit && !closed && (
        <div className="row-gap">
          <Badge tone={stageTone(b.stage)}>현재: {STAGE_LABELS[b.stage]}</Badge>
          {prev && <button className="btn" disabled={busy} onClick={() => run(() => setStage(d.content.id, prev, null))}>← {STAGE_LABELS[prev]}(으)로</button>}
          {next && <button className="btn btn-primary" disabled={busy} onClick={() => run(() => setStage(d.content.id, next, null))}>{STAGE_LABELS[next]}(으)로 →</button>}
          {canAdmin && <button className="btn btn-danger" disabled={busy} onClick={() => { if (confirm('이 제작을 취소할까요?')) void run(() => setStage(d.content.id, 'cancelled', '관리자 취소')); }}>취소</button>}
        </div>
      )}

      <div className="chip-list" role="tablist">
        {(Object.keys(TAB_LABELS) as Tab[]).map((t) => (
          <button key={t} role="tab" aria-selected={tab === t} className={`btn btn-sm ${tab === t ? 'btn-primary' : ''}`} onClick={() => setTab(t)}>{TAB_LABELS[t]}</button>
        ))}
      </div>

      {tab === 'brief' && <BriefTab d={d} canEdit={canEdit} onChanged={reload} />}
      {tab === 'production' && (
        <>
          {canEdit && (b.stage === 'production' || b.stage === 'revision') ? (
            <Panel title="제작" subtitle={current ? `v${current.version_no} 기준으로 편집 → 새 버전 저장` : '첫 버전을 만드십시오'}>
              <Editor key={current?.id ?? 'new'} contentId={d.content.id} brief={b} assets={d.assets} renderAssets={renderAssets} onSaved={reload}
                base={current?.body ?? newDoc(b.formats[0], b.deliverable === 'card_news' ? b.page_count : 1, b.brand)} />
            </Panel>
          ) : (
            <Panel title="현재 버전 미리보기" subtitle={b.stage === 'review' ? '검수 중에는 편집할 수 없습니다(수정 요청 시 수정 단계로).' : undefined}>
              {current ? <VersionView v={current} title={d.content.title} assets={renderAssets} /> : <div className="muted">아직 버전이 없습니다. 제작 단계에서 만듭니다.</div>}
            </Panel>
          )}
          <AssetsPanel contentId={d.content.id} assets={d.assets} canEdit={canEdit} open={assetsOpen} onChanged={reload} />
          {canEdit && assetsOpen && <IngestTestPanel key={d.content.id} contentId={d.content.id} stage={b.stage} renderAssets={renderAssets} onChanged={reload} />}
        </>
      )}
      {tab === 'compare' && <CompareTab d={d} assets={renderAssets} canRestore={canEdit && (b.stage === 'production' || b.stage === 'revision')} onRestored={reload} />}
      {tab === 'review' && (
        <>
          <ReviewPanel d={d} canReview={canEdit} canDecide={canAdmin} onChanged={reload} />
          {(b.stage === 'approved' || b.stage === 'withdrawn') && <PublishPanel d={d} canEdit={canEdit} canAdmin={canAdmin} onChanged={reload} />}
          {b.stage === 'approved' && <PostPackagePanel d={d} />}
        </>
      )}
      {tab === 'history' && <HistoryTab d={d} />}
    </div>
  );
}

/** 버전 미리보기 + 내려받기(승인·잠금 전에는 "검수용 초안" 표시가 들어감) */
function VersionView({ v, title, assets }: { v: StudioVersion; title: string; assets: RenderAssets }) {
  const [page, setPage] = useState(0);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const doc = v.body;
  const final = v.locked_at !== null && !v.has_mock;
  const base = `${safeName(title)}_v${v.version_no}`;
  const svgOf = (i: number) => {
    const s = renderPage(doc, i, assets).svg;
    return final ? s : withDraftMark(s, doc.format.width, doc.format.height);
  };
  const dl = async (kind: 'png' | 'jpg' | 'svg' | 'json') => {
    setBusy(true);
    setFailed(false);
    try {
      if (kind === 'json') {
        downloadBlob(new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' }), `${base}.json`);
        return;
      }
      for (let i = 0; i < doc.pages.length; i++) {
        const name = `${base}${doc.pages.length > 1 ? `_${String(i + 1).padStart(2, '0')}` : ''}${final ? '' : '_draft'}`;
        if (kind === 'svg') downloadBlob(svgBlob(svgOf(i)), `${name}.svg`);
        else downloadBlob(await rasterize(svgOf(i), doc.format.width, doc.format.height, kind === 'png' ? 'image/png' : 'image/jpeg'), `${name}.${kind}`);
      }
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="studio-version">
      <div className="row-gap">
        <span>v{v.version_no}{v.variant_label ? ` (${v.variant_label})` : ''} · {fmtFormat(doc.format)}</span>
        {v.locked_at && <Badge tone="good">승인·잠금 {fmtDateTime(v.locked_at)}</Badge>}
        {v.has_mock && <Badge tone="warning">모의 포함 — 실제 산출물 아님</Badge>}
        {v.lint && !v.lint.ok && <Badge tone="serious">서버 검사 차단 {v.lint.issues.filter((i) => i.severity === 'block').length}건</Badge>}
      </div>
      {doc.pages.length > 1 && (
        <div className="chip-list">
          {doc.pages.map((_, i) => <button key={i} className={`btn btn-sm ${i === page ? 'btn-primary' : ''}`} onClick={() => setPage(i)}>{i + 1}p</button>)}
        </div>
      )}
      <PagePreview doc={doc} index={Math.min(page, doc.pages.length - 1)} assets={assets} />
      <div className="row-gap">
        {(['png', 'jpg', 'svg', 'json'] as const).map((k) => <button key={k} className="btn btn-sm" disabled={busy} onClick={() => void dl(k)}>{DELIVERY_LABELS[k]} 내려받기</button>)}
        <span className="muted small">{final ? '최종본(승인·잠금)' : '승인 전: "검수용 초안" 표시 포함'} · PDF 미구현</span>
      </div>
      {failed && <div className="alert alert-error" role="alert">내려받기 실패: 이미지를 변환하지 못했습니다. 새로고침 후 다시 시도하십시오.</div>}
      {v.lint && v.lint.issues.length > 0 && (
        <ul className="compact-list small">
          {v.lint.issues.map((i, k) => <li key={k}>{i.severity === 'block' ? '차단' : '경고'} · {LINT_LABELS[i.code] ?? i.code}{typeof i.detail === 'string' ? `: ${i.detail}` : ''}</li>)}
        </ul>
      )}
    </div>
  );
}

function BriefTab({ d, canEdit, onChanged }: { d: StudioDetail; canEdit: boolean; onChanged: () => void }) {
  const b = d.brief;
  const editable = canEdit && ['brief', 'plan', 'copy_concept'].includes(b.stage);
  const str = (o: Record<string, unknown> | null, k: string) => (typeof o?.[k] === 'string' ? (o[k] as string) : Array.isArray(o?.[k]) ? (o[k] as string[]).join('\n') : '');
  const [summary, setSummary] = useState(str(b.plan, 'summary'));
  const [message, setMessage] = useState(str(b.plan, 'key_message'));
  const [structure, setStructure] = useState(str(b.plan, 'structure'));
  const [copy, setCopy] = useState(str(b.concept, 'copy'));
  const [visual, setVisual] = useState(str(b.concept, 'visual'));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DataError | null>(null);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await updatePlan(d.content.id,
        { summary, key_message: message, structure: structure.split('\n').map((s) => s.trim()).filter(Boolean) },
        { copy: copy.split('\n').map((s) => s.trim()).filter(Boolean), visual });
      onChanged();
    } catch (e) {
      setError(e instanceof DataError ? e : toDataError(e));
    } finally {
      setBusy(false);
    }
  };
  const list = (xs: string[]) => (xs.length ? xs.map((x) => <span key={x} className="chip">{x}</span>) : <span className="muted">없음</span>);
  return (
    <div className="grid-2">
      <Panel title="의뢰서">
        <dl className="studio-dl">
          <dt>목적</dt><dd>{b.purpose}</dd>
          <dt>대상</dt><dd>{b.audience ?? '-'}</dd>
          <dt>톤</dt><dd>{b.tone ?? '-'}</dd>
          <dt>필수 문구</dt><dd className="chip-list">{list(b.required_copy)}</dd>
          <dt>가격·조건 원문</dt><dd className="chip-list">{list(b.price_terms)}</dd>
          <dt>금지 표현(추가)</dt><dd className="chip-list">{list(b.prohibitions)}</dd>
          <dt>레퍼런스</dt><dd>{b.reference_notes ?? '-'}</dd>
          <dt>납품 형식</dt><dd>{b.delivery_formats.map((f) => DELIVERY_LABELS[f]).join(', ')}</dd>
        </dl>
      </Panel>
      <Panel title="기획안 · 카피·시각 콘셉트" subtitle={editable ? '제작 전 단계에서만 수정' : '제작 단계 이후 고정'}>
        {error && <div className="alert alert-error">{error.message}</div>}
        <div className="form-grid">
          <label className="span-2">기획 요약<textarea rows={2} disabled={!editable} value={summary} onChange={(e) => setSummary(e.target.value)} /></label>
          <label className="span-2">핵심 메시지<input disabled={!editable} value={message} onChange={(e) => setMessage(e.target.value)} /></label>
          <label className="span-2">구성(페이지·칸별, 한 줄에 하나)<textarea rows={3} disabled={!editable} value={structure} onChange={(e) => setStructure(e.target.value)} /></label>
          <label className="span-2">카피 후보(한 줄에 하나)<textarea rows={3} disabled={!editable} value={copy} onChange={(e) => setCopy(e.target.value)} /></label>
          <label className="span-2">시각 콘셉트(사진·색·배치)<textarea rows={2} disabled={!editable} value={visual} onChange={(e) => setVisual(e.target.value)} /></label>
        </div>
        {editable && <div className="row-gap"><button className="btn btn-primary" disabled={busy} onClick={save}>저장</button></div>}
      </Panel>
    </div>
  );
}

function CompareTab({ d, assets, canRestore, onRestored }: { d: StudioDetail; assets: RenderAssets; canRestore: boolean; onRestored: () => void }) {
  const vs = d.versions;
  const [a, setA] = useState(vs.length > 1 ? vs[vs.length - 2].id : vs[0]?.id ?? '');
  const [b, setB] = useState(vs[vs.length - 1]?.id ?? '');
  const va = vs.find((v) => v.id === a);
  const vb = vs.find((v) => v.id === b);
  const diffs = useMemo(() => (va && vb ? diffDocs(va.body, vb.body) : []), [va, vb]);
  const [error, setError] = useState<DataError | null>(null);
  if (vs.length === 0) return <Panel title="버전 비교"><div className="muted">버전이 없습니다.</div></Panel>;
  const label = (v: StudioVersion) => `v${v.version_no}${v.variant_label ? ` (${v.variant_label})` : ''}${v.locked_at ? ' · 잠금' : ''}`;
  return (
    <Panel title="버전 비교" subtitle="변형안·수정 전후를 나란히 비교합니다. 이전 버전 복원은 새 버전 번호로 복사됩니다(이력 보존).">
      {error && <div className="alert alert-error">{error.message}</div>}
      <div className="studio-compare">
        {[{ v: va, set: setA, id: a }, { v: vb, set: setB, id: b }].map((col, k) => (
          <div key={k}>
            <select value={col.id} onChange={(e) => col.set(e.target.value)} aria-label={k === 0 ? '비교 기준 버전' : '비교 대상 버전'}>
              {vs.map((v) => <option key={v.id} value={v.id}>{label(v)}</option>)}
            </select>
            {col.v && <PagePreview doc={col.v.body} index={0} assets={assets} maxWidth={360} />}
            {col.v && <div className="muted small">{col.v.change_note ?? ''} · {fmtDateTime(col.v.created_at)} · {col.v.created_by_agent ?? (col.v.created_by_actor === 'user' ? '관리자' : col.v.created_by_actor)}</div>}
            {canRestore && col.v && col.v.id !== d.content.current_version_id && (
              <button className="btn btn-sm" onClick={() => restoreVersion(col.v!.id, null).then(onRestored, (e) => setError(e instanceof DataError ? e : toDataError(e)))}>이 버전을 현재로 복원</button>
            )}
          </div>
        ))}
      </div>
      {diffs.length === 0 ? <div className="muted">텍스트·구성 차이 없음</div> : (
        <div className="table-scroll">
          <table className="data-table">
            <thead><tr><th>페이지</th><th>항목</th><th>기준</th><th>대상</th></tr></thead>
            <tbody>{diffs.map((x, i) => <tr key={i}><td>{x.page || '-'}</td><td>{x.field}</td><td className="small">{x.before || '-'}</td><td className="small">{x.after || '-'}</td></tr>)}</tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

function HistoryTab({ d }: { d: StudioDetail }) {
  const ver = (id: string | null) => (id ? `v${d.versions.find((v) => v.id === id)?.version_no ?? '?'}` : '');
  return (
    <div className="grid-2">
      <Panel title="단계 이력">
        <ul className="notice-list">
          {d.events.map((e, i) => (
            <li key={i}>
              <span className="notice-title">{e.from_stage ? `${STAGE_LABELS[e.from_stage]} → ` : ''}{STAGE_LABELS[e.to_stage]} {ver(e.version_id)}{e.note ? ` · ${e.note}` : ''}</span>
              <span className="muted small">{e.actor_agent ?? (e.actor_type === 'user' ? '관리자' : e.actor_type)} · {fmtDateTime(e.created_at)}</span>
            </li>
          ))}
        </ul>
      </Panel>
      <Panel title="결정·버전">
        <ul className="notice-list">
          {d.approvals.map((a) => (
            <li key={a.id}><span className="notice-title">{ver(a.version_id)} {a.status === 'approved' ? '승인' : a.status === 'rejected' ? '반려' : a.status === 'changes_requested' ? '수정 요청' : '대기'}{a.rating ? ` · ${a.rating}점` : ''}{a.comment ? ` · ${a.comment}` : ''}</span><span className="muted small">{a.decided_at ? fmtDateTime(a.decided_at) : ''}</span></li>
          ))}
          {d.versions.slice().reverse().map((v) => (
            <li key={v.id}><span className="notice-title">v{v.version_no}{v.variant_label ? ` (${v.variant_label})` : ''} · {v.change_note ?? '메모 없음'}</span><span className="muted small">{v.created_by_agent ?? '관리자'} · {fmtDateTime(v.created_at)}</span></li>
          ))}
        </ul>
      </Panel>
    </div>
  );
}
