import { useMemo, useState } from 'react';
import { Badge } from '../../components/ui/Badge';
import { Panel } from '../../components/ui/Panel';
import { fmtDateTime } from '../../lib/format';
import {
  CONCEPT_PRESETS, OUTPUT_LABELS, buildDirective, clampSeconds, mergePreset, readSavedPreset,
  type ConceptId, type OutputKind,
} from '../../lib/studio/conceptPresets';
import type { StudioBrief } from '../../lib/studio/types';
import { updatePlan } from '../../services/studioService';
import { DataError, toDataError } from '../../services/errors';

/**
 * A/B 콘셉트 선택 → 이미지/영상 제작 지시문 확인·복사 → 기획에 반영(concept.preset 키만 저장).
 * 사용자 작성 기획·카피·시각 콘셉트 문구는 바꾸지 않으며, 제작 단계 이후에는 서버가 저장을 막는다.
 */
export function ConceptPresetPanel({ contentId, title, brief, editable, onChanged }: {
  contentId: string; title: string; brief: StudioBrief; editable: boolean; onChanged: () => void;
}) {
  const saved = readSavedPreset(brief.concept);
  const [concept, setConcept] = useState<ConceptId>(saved?.concept ?? 'A');
  const [output, setOutput] = useState<OutputKind>(saved?.output ?? (brief.channel === 'instagram_story' ? 'shorts' : 'feed'));
  const [seconds, setSeconds] = useState(clampSeconds(saved?.seconds));
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<DataError | null>(null);
  const keyMessage = typeof brief.plan?.key_message === 'string' ? brief.plan.key_message : '';
  const directive = useMemo(() => buildDirective({
    concept, output, topic: title, purpose: brief.purpose, keyMessage, audience: brief.audience,
    pageCount: brief.deliverable === 'card_news' ? brief.page_count : 1, seconds,
  }), [concept, output, title, brief, keyMessage, seconds]);
  const p = CONCEPT_PRESETS[concept];
  const changed = !saved || saved.directive !== directive;

  const copy = async () => {
    setError(null);
    try {
      await navigator.clipboard.writeText(directive);
      setNote('지시문을 복사했습니다.');
    } catch {
      setNote('자동 복사가 막혀 있습니다. 아래 지시문을 직접 선택해 복사하십시오.');
    }
  };
  const apply = async () => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      await updatePlan(contentId, null, mergePreset(brief.concept, { concept, output, seconds: output === 'shorts' ? seconds : undefined, directive, applied_at: new Date().toISOString() }));
      setNote('기획에 반영했습니다(기존 기획·카피·시각 콘셉트 문구는 그대로).');
      onChanged();
    } catch (e) {
      setError(e instanceof DataError ? e : toDataError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel title="A/B 콘텐츠 콘셉트 · 제작 지시문" subtitle="수동 제작용 지시문입니다. 유료 생성·자동 게시와 연결되어 있지 않습니다(미연동).">
      {error && <div className="alert alert-error" role="alert">{error.message}</div>}
      {note && <div className="alert alert-info" role="status">{note}</div>}
      <div className="row-gap">
        {saved ? <Badge tone="good">반영됨: {CONCEPT_PRESETS[saved.concept].name} · {OUTPUT_LABELS[saved.output]} · {fmtDateTime(saved.applied_at)}</Badge> : <Badge tone="neutral">미반영(선택만 된 상태는 저장되지 않음)</Badge>}
        {saved && changed && <Badge tone="warning">현재 선택이 반영본과 다름</Badge>}
      </div>
      <div className="chip-list" role="radiogroup" aria-label="콘셉트 선택">
        {(Object.keys(CONCEPT_PRESETS) as ConceptId[]).map((id) => (
          <label key={id} className="check"><input type="radio" name="concept" checked={concept === id} onChange={() => setConcept(id)} />{CONCEPT_PRESETS[id].name}</label>
        ))}
        <span className="muted">|</span>
        {(Object.keys(OUTPUT_LABELS) as OutputKind[]).map((o) => (
          <label key={o} className="check"><input type="radio" name="output" checked={output === o} onChange={() => setOutput(o)} />{OUTPUT_LABELS[o]}</label>
        ))}
        {output === 'shorts' && (
          <label className="check">길이(초)<input aria-label="숏폼 길이(초)" type="number" min={10} max={60} value={seconds} onChange={(e) => setSeconds(clampSeconds(Number(e.target.value)))} style={{ width: 70 }} /></label>
        )}
      </div>
      <div className="small">
        <strong>{p.name}</strong> — {p.summary}
        <ul className="compact-list">{p.rules.map((r) => <li key={r}>{r}</li>)}<li>제외: {p.avoid.join(', ')}</li></ul>
        <div>기준 시안: <a href={p.referenceUrl} target="_blank" rel="noopener noreferrer">승인 방향 기준 이미지 링크</a> <span className="muted">(관리자 개인 Library — 접근·실물 연동 미확인, 썸네일 없음)</span></div>
      </div>
      <pre aria-label="제작 지시문" className="small" style={{ whiteSpace: 'pre-wrap', maxHeight: 320, overflow: 'auto' }}>{directive}</pre>
      <div className="row-gap">
        <button type="button" className="btn" onClick={() => void copy()}>지시문 복사</button>
        {editable && <button type="button" className="btn btn-primary" disabled={busy || !changed} onClick={() => void apply()}>{busy ? '반영 중…' : '기획에 반영'}</button>}
        {!editable && <span className="muted small">제작 단계 이후에는 반영본이 고정됩니다(복사만 가능).</span>}
      </div>
    </Panel>
  );
}
