import { useEffect, useRef, useState, type FormEvent } from 'react';
import { CHANNEL_DEFAULT_RATIO, CHANNEL_LABELS, DELIVERABLE_LABELS, DELIVERY_LABELS, RATIO_LABELS, RATIO_PRESETS, fmtFormat, ratioOk } from '../../lib/studio/formats';
import type { Channel, Deliverable, DeliveryFormat, Format, Ratio } from '../../lib/studio/types';
import { createStudio } from '../../services/studioService';
import { DataError, toDataError } from '../../services/errors';

const lines = (s: string) => s.split('\n').map((x) => x.trim()).filter(Boolean);

interface Props {
  onCreated: (contentId: string) => void;
  /** 응답 전에 폼이 닫힌 경우의 결과. 사용자가 이미 다른 화면에 있으므로 화면을 옮기면 안 된다 */
  onLateResult: (title: string, error: DataError | null) => void;
  onDirty: () => void;
}

/** 제작 의뢰서. 필수 문구·가격·조건은 결과물에 원문 그대로 들어가야 하며 서버가 검사한다 */
export function BriefForm({ onCreated, onLateResult, onDirty }: Props) {
  const alive = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const [title, setTitle] = useState('');
  const [deliverable, setDeliverable] = useState<Deliverable>('ad_image');
  const [brand, setBrand] = useState('화이트이치과');
  const [branch, setBranch] = useState('');
  const [purpose, setPurpose] = useState('');
  const [channel, setChannel] = useState<Channel>('instagram_feed');
  const [formats, setFormats] = useState<Format[]>([RATIO_PRESETS['1:1']]);
  const [ratio, setRatio] = useState<Ratio>('1:1');
  const [cw, setCw] = useState(1080);
  const [ch, setCh] = useState(1080);
  const [pages, setPages] = useState(5);
  const [audience, setAudience] = useState('');
  const [required, setRequired] = useState('');
  const [prices, setPrices] = useState('');
  const [refs, setRefs] = useState('');
  const [tone, setTone] = useState('');
  const [prohibit, setProhibit] = useState('');
  const [delivery, setDelivery] = useState<DeliveryFormat[]>(['png', 'svg']);
  const [isTest, setIsTest] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DataError | null>(null);

  const picked: Format = ratio === 'custom' ? { ratio, width: cw, height: ch } : RATIO_PRESETS[ratio];
  const addFormat = () => {
    const f = picked;
    if (!ratioOk(f)) {
      setError(new DataError('invalid', '규격이 비율과 맞지 않거나 320~4096px 범위를 벗어났습니다.'));
      return;
    }
    if (!formats.some((x) => fmtFormat(x) === fmtFormat(f)) && formats.length < 6) {
      setFormats([...formats, f]);
      onDirty();
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (formats.length === 0) return setError(new DataError('invalid', '규격을 1개 이상 지정하십시오.'));
    setBusy(true);
    try {
      const r = await createStudio({
        title: title.trim(),
        deliverable,
        brand: brand.trim(),
        branch: branch.trim(),
        purpose: purpose.trim(),
        channel,
        formats,
        page_count: deliverable === 'card_news' ? pages : 1,
        audience,
        required_copy: lines(required),
        price_terms: lines(prices),
        reference_notes: refs,
        tone,
        prohibitions: lines(prohibit),
        delivery_formats: delivery,
      }, isTest);
      if (alive.current) onCreated(r.content_id);
      else onLateResult(title.trim(), null);
    } catch (err) {
      const failed = err instanceof DataError ? err : toDataError(err);
      if (alive.current) setError(failed);
      else onLateResult(title.trim(), failed);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="panel" onSubmit={submit}>
      <header className="panel-head">
        <div>
          <h2 className="panel-title">새 제작 의뢰</h2>
          <div className="panel-sub">등록하면 공동 작업실에 제작 작업이 함께 만들어집니다(자동 워커 대상 아님). 환자 이름·연락처 등 식별 정보는 입력하지 마십시오.</div>
        </div>
      </header>
      {/* 등록 중에 고친 내용은 전송되지 않으므로 응답까지 입력을 잠근다 */}
      <fieldset disabled={busy} style={{ display: 'contents' }}>
        <div className="panel-body">
          {error && <div className="alert alert-error" role="alert">{error.message}</div>}
          <div className="form-grid">
            <label className="span-2">주제(제목)<input required minLength={2} maxLength={120} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="예: 12월 스케일링 이벤트 피드 광고" /></label>
            <label>결과물 유형
              <select value={deliverable} onChange={(e) => setDeliverable(e.target.value as Deliverable)}>
                {(Object.keys(DELIVERABLE_LABELS) as Deliverable[]).map((d) => <option key={d} value={d}>{DELIVERABLE_LABELS[d]}</option>)}
              </select>
            </label>
            {deliverable === 'card_news' ? (
              <label>페이지 수(2~20)<input type="number" min={2} max={20} value={pages} onChange={(e) => setPages(Number(e.target.value))} /></label>
            ) : <span />}
            <label>브랜드<input required value={brand} onChange={(e) => setBrand(e.target.value)} /></label>
            <label className="span-2">목적<input required value={purpose} onChange={(e) => setPurpose(e.target.value)} placeholder="예: 연말 스케일링 예약 유도" /></label>
            <label>채널
              <select value={channel} onChange={(e) => {
                const c = e.target.value as Channel;
                setChannel(c);
                const r = CHANNEL_DEFAULT_RATIO[c];
                setRatio(r);
                setFormats([RATIO_PRESETS[r]]);
              }}>
                {(Object.keys(CHANNEL_LABELS) as Channel[]).map((c) => <option key={c} value={c}>{CHANNEL_LABELS[c]}</option>)}
              </select>
            </label>
            <div className="span-2">
              <div className="field-label">규격(최대 6개)</div>
              <div className="chip-list">
                {formats.map((f) => (
                  <span key={fmtFormat(f)} className="chip">{fmtFormat(f)}
                    <button type="button" aria-label="규격 삭제" onClick={() => { setFormats(formats.filter((x) => x !== f)); onDirty(); }}>×</button>
                  </span>
                ))}
                <select aria-label="비율" value={ratio} onChange={(e) => setRatio(e.target.value as Ratio)}>
                  {(Object.keys(RATIO_LABELS) as Ratio[]).map((r) => <option key={r} value={r}>{RATIO_LABELS[r]}</option>)}
                </select>
                {ratio === 'custom' && (
                  <>
                    <input aria-label="가로(px)" type="number" min={320} max={4096} value={cw} onChange={(e) => setCw(Number(e.target.value))} style={{ width: 90 }} />
                    ×
                    <input aria-label="세로(px)" type="number" min={320} max={4096} value={ch} onChange={(e) => setCh(Number(e.target.value))} style={{ width: 90 }} />
                  </>
                )}
                <button type="button" className="btn btn-sm" onClick={addFormat}>규격 추가</button>
              </div>
              {!formats.some((f) => fmtFormat(f) === fmtFormat(picked)) && (
                <div className="muted small">선택한 {fmtFormat(picked)} 은(는) 아직 의뢰에 없습니다. 쓰려면 ‘규격 추가’를 누르십시오.</div>
              )}
            </div>
            <label>필수 문구(한 줄에 하나, 원문 그대로)<textarea rows={3} value={required} onChange={(e) => setRequired(e.target.value)} placeholder="화이트이치과" /></label>
            <label>가격·조건 원문(한 줄에 하나, 한 글자도 바뀌면 안 됨)<textarea rows={3} value={prices} onChange={(e) => setPrices(e.target.value)} placeholder={'스케일링 19,000원\n1인 1회, 12월 31일까지'} /></label>
          </div>
          <details>
            <summary>상세 조건(선택) — 지점·대상·레퍼런스·톤·금지 표현·납품 형식</summary>
            <div className="form-grid">
              <label>지점<input value={branch} onChange={(e) => setBranch(e.target.value)} placeholder="예: 본점" /></label>
              <label>대상<input value={audience} onChange={(e) => setAudience(e.target.value)} placeholder="예: 30~50대 직장인" /></label>
              <label>레퍼런스(설명·링크)<textarea rows={2} value={refs} onChange={(e) => setRefs(e.target.value)} /></label>
              <label>톤<input value={tone} onChange={(e) => setTone(e.target.value)} placeholder="예: 차분하고 신뢰감, 과장 없음" /></label>
              <label>금지 표현(한 줄에 하나, 공통 금지 표현에 추가)<textarea rows={2} value={prohibit} onChange={(e) => setProhibit(e.target.value)} /></label>
              <div>
                <div className="field-label">납품 형식</div>
                <div className="chip-list">
                  {(Object.keys(DELIVERY_LABELS) as DeliveryFormat[]).map((d) => (
                    <label key={d} className="check">
                      <input type="checkbox" checked={delivery.includes(d)} disabled={d === 'pdf'}
                        onChange={(e) => setDelivery(e.target.checked ? [...delivery, d] : delivery.filter((x) => x !== d))} />
                      {DELIVERY_LABELS[d]}
                    </label>
                  ))}
                </div>
              </div>
            </div>
          </details>
          <label className="check"><input type="checkbox" checked={isTest} onChange={(e) => setIsTest(e.target.checked)} /> 공식 시험 의뢰(합성 자료 전용, 등록 후 변경 불가)</label>
          <div className="row-gap">
            <button className="btn btn-primary" disabled={busy || delivery.length === 0}>{busy ? '등록 중…' : '의뢰 등록'}</button>
          </div>
        </div>
      </fieldset>
    </form>
  );
}
