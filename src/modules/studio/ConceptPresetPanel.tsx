import { useMemo, useState } from 'react';
import { useAuth } from '../../auth/AuthContext';
import { Badge } from '../../components/ui/Badge';
import { Panel } from '../../components/ui/Panel';
import { fmtDateTime } from '../../lib/format';
import { DRAFT_ERRORS, browserDraftStorage, loadDraft, saveDraft, type ConceptDraft } from '../../lib/studio/conceptDraft';
import {
  CONCEPT_PRESETS, OUTPUT_LABELS, SHORTS_MAX_SECONDS, SHORTS_MIN_SECONDS, buildDirective, clampSeconds,
  type ConceptId, type OutputKind,
} from '../../lib/studio/conceptPresets';
import type { StudioBrief } from '../../lib/studio/types';

type Props = { contentId: string; title: string; brief: StudioBrief; editable: boolean };

/** 계정·콘텐츠가 바뀌면 key 로 재마운트(이전 반영본·선택값 초기화) */
export function ConceptPresetPanel(props: Props) {
  const uid = useAuth().profile?.user_id ?? null;
  return <PresetPanel key={`${uid}:${props.contentId}`} userId={uid} {...props} />;
}

/** A/B 선택 → 지시문 확인·복사 → 임시 초안 고정. 서버(기획·승인본)에는 쓰지 않는다(conceptDraft.ts) */
function PresetPanel({ userId, contentId, title, brief, editable }: Props & { userId: string | null }) {
  const storage = useMemo(() => browserDraftStorage(), []);
  const [saved, setSaved] = useState<ConceptDraft | null>(() => loadDraft(storage, userId, contentId));
  const [concept, setConcept] = useState<ConceptId>(saved?.concept ?? 'A');
  const [output, setOutput] = useState<OutputKind>(saved?.output ?? (brief.channel === 'instagram_story' ? 'shorts' : 'feed'));
  const [seconds, setSeconds] = useState(clampSeconds(saved?.seconds));
  const [confirmed, setConfirmed] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const make = (c: ConceptId, o: OutputKind, s?: number) => buildDirective({
    concept: c, output: o, topic: title, purpose: brief.purpose, audience: brief.audience, seconds: s,
    keyMessage: typeof brief.plan?.key_message === 'string' ? brief.plan.key_message : '',
    pageCount: brief.deliverable === 'card_news' ? brief.page_count : 1,
  });
  const draftDirective = make(concept, output, seconds);
  const savedDirective = saved && make(saved.concept, saved.output, saved.seconds);
  const differs = !!saved && (saved.concept !== concept || saved.output !== output || (output === 'shorts' && saved.seconds !== seconds));
  const p = CONCEPT_PRESETS[concept];
  const pre = { className: 'small', style: { whiteSpace: 'pre-wrap', maxHeight: 320, overflow: 'auto' } } as const;

  const copy = async (text: string, label: string) => {
    if (!confirmed) return setError(DRAFT_ERRORS.unconfirmed);
    setError(null);
    try {
      await navigator.clipboard.writeText(text);
      setNote(`${label}을 복사했습니다. 기획에 넣으려면 위 입력란에 붙여넣고 저장하십시오.`);
    } catch {
      setNote('자동 복사가 막혀 있습니다. 직접 선택해 복사하십시오.');
    }
  };
  const apply = () => {
    setNote(null);
    const r = saveDraft(storage, userId, contentId, { editable, confirmed }, {
      concept, output, seconds: output === 'shorts' ? seconds : undefined, applied_at: new Date().toISOString(),
    });
    if (!r.ok) return setError(DRAFT_ERRORS[r.reason]);
    setError(null);
    setSaved(r.draft);
    setNote('선택값만 이 브라우저·계정에 임시 초안으로 고정했습니다(지시문 전문 미저장 · 서버 기획 그대로).');
  };
  return (
    <Panel title="A/B 콘텐츠 콘셉트 · 제작 지시문" subtitle="수동 제작용 지시문입니다. 유료 생성·자동 게시와 연결되어 있지 않습니다(미연동).">
      {error && <div className="alert alert-error" role="alert">{error}</div>}
      {note && <div className="alert alert-info" role="status">{note}</div>}
      <label className="check alert alert-warning small">
        <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
        제목·목적·핵심 메시지·대상에 환자 이름·연락처 등 식별정보가 없음을 확인했습니다(고정·복사 전 필수, 있으면 기획에서 먼저 삭제).
      </label>
      <div className="row-gap">
        {saved
          ? <Badge tone="good">임시 초안 반영본: {CONCEPT_PRESETS[saved.concept].name} · {OUTPUT_LABELS[saved.output]}{saved.seconds ? ` · ${saved.seconds}초` : ''} · {fmtDateTime(saved.applied_at)}</Badge>
          : <Badge tone="neutral">반영본 없음</Badge>}
        {differs && <Badge tone="warning">현재 선택이 반영본과 다름</Badge>}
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
          <label className="check">길이(초, {SHORTS_MIN_SECONDS}~{SHORTS_MAX_SECONDS})<input aria-label="숏폼 길이(초)" type="number" min={SHORTS_MIN_SECONDS} max={SHORTS_MAX_SECONDS} value={seconds} onChange={(e) => setSeconds(clampSeconds(Number(e.target.value)))} style={{ width: 70 }} /></label>
        )}
      </div>
      <div className="small">
        <strong>{p.name}</strong> — {p.summary}
        <ul className="compact-list">{p.rules.map((r) => <li key={r}>{r}</li>)}<li>제외: {p.avoid.join(', ')}</li></ul>
        <div>기준 시안: <a href={p.referenceUrl} target="_blank" rel="noopener noreferrer">승인 방향 기준 이미지 링크</a> <span className="muted">(관리자 개인 Library — 접근·실물 연동 미확인, 썸네일 없음)</span></div>
      </div>
      {savedDirective && (
        <section aria-label="반영본">
          <h4 className="small">반영본(고정된 선택 + 서버 기획 내용)</h4>
          <pre aria-label="반영본 지시문" {...pre}>{savedDirective}</pre>
          <button type="button" className="btn btn-primary" onClick={() => void copy(savedDirective, '반영본 지시문')}>반영본 복사</button>
        </section>
      )}
      <section aria-label="복사용 임시 지시문">
        <h4 className="small">복사용 임시 지시문(현재 선택 · 미저장)</h4>
        <pre aria-label="임시 지시문" {...pre}>{draftDirective}</pre>
        <div className="row-gap">
          <button type="button" className={saved ? 'btn' : 'btn btn-primary'} onClick={() => void copy(draftDirective, '임시 지시문')}>임시 지시문 복사</button>
          {editable
            ? <button type="button" className="btn" disabled={!!saved && !differs} onClick={apply}>임시 초안으로 고정</button>
            : <span className="muted small">제작 단계 이후에는 반영본이 고정됩니다(복사만 가능).</span>}
        </div>
      </section>
    </Panel>
  );
}
