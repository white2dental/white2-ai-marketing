import { useCallback, useMemo, useState } from 'react';
import { fmtFormat, sameFormat, TEMPLATE_LABELS } from '../../lib/studio/formats';
import { LINT_LABELS, lintDoc } from '../../lib/studio/lint';
import { TEXT_FIELDS, type LayoutDoc, type StudioAsset, type StudioBrief, type TemplateId, type TextField } from '../../lib/studio/types';
import { saveVersion } from '../../services/studioService';
import { DataError, toDataError } from '../../services/errors';
import { ImagePicker } from './ImagePicker';
import { placeReason, slotsOf, type ImageSlot } from './imageChoice';
import { PagePreview } from './Preview';
import { FIELD_LABELS, assetLabel } from './studioLogic';
import type { AssetUrls } from './useAssetUrls';

const MULTI: TextField[] = ['body', 'conditions', 'footnote'];
/** 레이아웃 편집기: 텍스트는 원문 그대로 입력, 미리보기는 실제 출력과 같은 렌더러 */
export function Editor({ contentId, brief, base, assets, renderAssets, onSaved }: {
  contentId: string;
  brief: StudioBrief;
  base: LayoutDoc;
  assets: StudioAsset[];
  renderAssets: AssetUrls;
  onSaved: () => void;
}) {
  const [doc, setDoc] = useState<LayoutDoc>(base);
  const [page, setPage] = useState(0);
  const [note, setNote] = useState('');
  const [variant, setVariant] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DataError | null>(null);
  const [overflow, setOverflow] = useState<string[]>([]);
  const lint = useMemo(() => lintDoc(doc, brief, assets), [doc, brief, assets]);
  const onOverflow = useCallback((f: string[]) => setOverflow(f), []);
  const p = doc.pages[page];

  const setPageField = (patch: Partial<LayoutDoc['pages'][number]>) =>
    setDoc((d) => ({ ...d, pages: d.pages.map((x, i) => (i === page ? { ...x, ...patch } : x)) }));
  const setText = (f: TextField, v: string) => setPageField({ texts: { ...p.texts, [f]: v } });
  const imageAssets = assets.filter((a) => a.asset_role !== 'reference');

  /** 목록 선택도 이미지 선택과 같은 조건: 쓸 수 없는 자산은 이유를 붙여 막되, 이미 쓰인 자산은 그대로 보인다 */
  const option = (a: StudioAsset) => {
    const why = placeReason(a, renderAssets);
    return <option key={a.id} value={a.id} disabled={!!why}>{assetLabel(a)}{why ? ` — ${why}` : ''}</option>;
  };

  /** 두 선택 경로의 공통 반영 지점. 빼기(null)는 항상 허용, 넣기는 조건을 다시 확인한다 */
  const place = (slot: ImageSlot, id: string | null) => {
    const a = assets.find((x) => x.id === id);
    if (id && (!a || placeReason(a, renderAssets))) return;
    setPageField(slot === 'photo' ? { photo: { asset_id: id } } : { background: { ...p.background, asset_id: id } });
  };

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await saveVersion(contentId, doc, note.trim() || null, variant.trim() || null);
      setNote('');
      onSaved();
    } catch (e) {
      setError(e instanceof DataError ? e : toDataError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="studio-editor">
      <div className="studio-editor-form">
        {error && <div className="alert alert-error" role="alert">{error.message}</div>}
        <div className="form-grid">
          <label>규격
            <select value={fmtFormat(doc.format)} onChange={(e) => {
              const f = brief.formats.find((x) => fmtFormat(x) === e.target.value);
              if (f) setDoc({ ...doc, format: f });
            }}>
              {brief.formats.map((f) => <option key={fmtFormat(f)}>{fmtFormat(f)}</option>)}
              {!brief.formats.some((f) => sameFormat(f, doc.format)) && <option>{fmtFormat(doc.format)}</option>}
            </select>
          </label>
          <label>로고
            <select value={doc.brand.logo_asset_id ?? ''} onChange={(e) => setDoc({ ...doc, brand: { ...doc.brand, logo_asset_id: e.target.value || null } })}>
              <option value="">(없음 — 브랜드명 텍스트)</option>
              {imageAssets.filter((a) => a.asset_role === 'logo').map((a) => <option key={a.id} value={a.id}>{assetLabel(a)}</option>)}
            </select>
          </label>
          <label>주 색상<input type="color" value={doc.brand.primary} onChange={(e) => setDoc({ ...doc, brand: { ...doc.brand, primary: e.target.value.toUpperCase() } })} /></label>
          <label>강조 색상<input type="color" value={doc.brand.accent} onChange={(e) => setDoc({ ...doc, brand: { ...doc.brand, accent: e.target.value.toUpperCase() } })} /></label>
        </div>

        {doc.pages.length > 1 && (
          <div className="chip-list" role="tablist" aria-label="페이지">
            {doc.pages.map((_, i) => (
              <button key={i} type="button" role="tab" aria-selected={i === page} className={`btn btn-sm ${i === page ? 'btn-primary' : ''}`} onClick={() => setPage(i)}>{i + 1}p</button>
            ))}
          </div>
        )}

        <ImagePicker assets={assets} urls={renderAssets} page={p} pageNo={page + 1} onApply={place} />

        <div className="form-grid">
          <label>템플릿
            <select value={p.template} onChange={(e) => setPageField({ template: e.target.value as TemplateId })}>
              {(Object.keys(TEMPLATE_LABELS) as TemplateId[]).map((t) => <option key={t} value={t}>{TEMPLATE_LABELS[t]}</option>)}
            </select>
          </label>
          <label>배경 색상<input type="color" value={p.background?.color ?? doc.brand.paper ?? '#F7F5F0'} onChange={(e) => setPageField({ background: { ...p.background, color: e.target.value.toUpperCase() } })} /></label>
          <label>배경 이미지
            <select value={p.background?.asset_id ?? ''} onChange={(e) => place('background', e.target.value || null)}>
              <option value="">(없음)</option>
              {assets.filter((a) => slotsOf(a).includes('background')).map(option)}
            </select>
          </label>
          <label>사진 칸(원본 비율 유지)
            <select value={p.photo?.asset_id ?? ''} onChange={(e) => place('photo', e.target.value || null)}>
              <option value="">(없음)</option>
              {assets.filter((a) => slotsOf(a).includes('photo')).map(option)}
            </select>
          </label>
          {TEXT_FIELDS.map((f) => (
            <label key={f} className={MULTI.includes(f) ? 'span-2' : ''}>{FIELD_LABELS[f]}
              {MULTI.includes(f)
                ? <textarea rows={2} value={p.texts[f] ?? ''} onChange={(e) => setText(f, e.target.value)} />
                : <input value={p.texts[f] ?? ''} onChange={(e) => setText(f, e.target.value)} />}
            </label>
          ))}
          {p.template === 'list' && (
            <label className="span-2">항목(한 줄에 하나, 최대 6개)
              <textarea rows={4} value={(p.items ?? []).join('\n')} onChange={(e) => setPageField({ items: e.target.value.split('\n').slice(0, 6) })} />
            </label>
          )}
        </div>

        <div className={`alert ${lint.ok ? 'alert-success' : 'alert-warning'}`}>
          <b>즉시 검사</b> {lint.ok ? '차단 항목 없음' : '차단 항목이 있어 검수·승인할 수 없습니다'} (저장 시 서버가 다시 검사)
          {lint.issues.length > 0 && (
            <ul className="compact-list">
              {lint.issues.map((i, k) => <li key={k}>{i.severity === 'block' ? '차단' : '경고'} · {LINT_LABELS[i.code] ?? i.code}{typeof i.detail === 'string' ? `: ${i.detail}` : ''}</li>)}
            </ul>
          )}
          {overflow.length > 0 && <div>미리보기에서 글자가 넘칩니다({overflow.join(', ')}) — 문구를 줄이거나 템플릿을 바꾸십시오.</div>}
        </div>

        <div className="form-grid">
          <label>변형안 이름(선택)<input maxLength={40} value={variant} onChange={(e) => setVariant(e.target.value)} placeholder="예: A안" /></label>
          <label>변경 메모<input maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} placeholder="무엇을 바꿨는지" /></label>
        </div>
        <div className="row-gap">
          <button className="btn btn-primary" onClick={save} disabled={busy}>{busy ? '저장 중…' : '새 버전으로 저장'}</button>
          <button className="btn" onClick={() => setDoc(base)} disabled={busy}>편집 취소(현재 버전으로)</button>
        </div>
      </div>
      <div className="studio-editor-preview">
        <PagePreview doc={doc} index={page} assets={renderAssets} maxWidth={460} onOverflow={onOverflow} />
        <div className="muted small">미리보기 = 내보내기와 같은 렌더러. 글꼴은 설치된 한글 글꼴(Pretendard·Noto Sans KR 등)에 따라 다를 수 있습니다.</div>
      </div>
    </div>
  );
}
