import { useState } from 'react';
import { useAuth } from '../../auth/AuthContext';
import { Panel } from '../../components/ui/Panel';
import { CONCEPT_PRESETS, OUTPUT_LABELS, buildDirective, clampSeconds, sessionChoice, type ConceptChoice } from '../../lib/studio/conceptPresets';
import type { StudioBrief } from '../../lib/studio/types';

type Props = { contentId: string; title: string; brief: StudioBrief; editable: boolean };

/** 계정·콘텐츠가 바뀌면 key 로 재마운트(이전 선택·확인 상태 초기화) */
export function ConceptPresetPanel(props: Props) {
  const uid = useAuth().profile?.user_id ?? null;
  return <PresetPanel key={`${uid}:${props.contentId}`} userId={uid} {...props} />;
}

/** A/B 선택 → 지시문 확인·복사. 서버에는 쓰지 않고, 기획 반영은 사용자가 위 입력란에 붙여넣어 기존 저장으로만 한다 */
function PresetPanel({ userId, contentId, title, brief, editable }: Props & { userId: string | null }) {
  const [choice, setChoiceState] = useState<ConceptChoice>(() => sessionChoice.get(userId, contentId)
    ?? { concept: 'A', output: brief.channel === 'instagram_story' ? 'shorts' : 'feed', seconds: 18 });
  const keyMessage = typeof brief.plan?.key_message === 'string' ? brief.plan.key_message : '';
  // 확인은 확인 당시의 제목·목적·핵심 메시지·대상에만 유효(입력이 바뀌면 자동 무효)
  const idInputs = JSON.stringify([title, brief.purpose, keyMessage, brief.audience]);
  const [confirmedFor, setConfirmedFor] = useState<string | null>(null);
  const confirmed = confirmedFor === idInputs;
  const [note, setNote] = useState<string | null>(null);
  const set = (patch: Partial<ConceptChoice>) => {
    const next = { ...choice, ...patch };
    setChoiceState(next);
    sessionChoice.set(userId, contentId, next);
  };
  const directive = buildDirective({
    ...choice, topic: title, purpose: brief.purpose, audience: brief.audience, keyMessage,
    pageCount: brief.deliverable === 'card_news' ? brief.page_count : 1,
  });
  const p = CONCEPT_PRESETS[choice.concept];
  const copy = async () => {
    if (!confirmed) return setNote('먼저 식별정보가 없음을 확인하십시오.');
    try {
      await navigator.clipboard.writeText(directive);
      setNote(editable ? '복사했습니다. 기획에 넣으려면 위 시각 콘셉트 입력란에 붙여넣고 저장하십시오.' : '복사했습니다(제작 단계 이후라 기획 반영 불가).');
    } catch {
      setNote('자동 복사가 막혀 있습니다. 직접 선택해 복사하십시오.');
    }
  };
  return (
    <Panel title="A/B 콘텐츠 콘셉트 · 제작 지시문" subtitle="수동 제작용(유료 생성·자동 게시 미연동). 선택은 이 세션에만 유지되며 서버에 저장되지 않습니다.">
      {note && <div className="alert alert-info" role="status">{note}</div>}
      <div className="chip-list">
        {(['A', 'B'] as const).map((id) => (
          <label key={id} className="check"><input type="radio" name="concept" checked={choice.concept === id} onChange={() => set({ concept: id })} />{CONCEPT_PRESETS[id].name}</label>
        ))}
        {(['feed', 'shorts'] as const).map((o) => (
          <label key={o} className="check"><input type="radio" name="output" checked={choice.output === o} onChange={() => set({ output: o })} />{OUTPUT_LABELS[o]}</label>
        ))}
        {choice.output === 'shorts' && (
          <label className="check">길이(15~20초)<input aria-label="숏폼 길이(초)" type="number" min={15} max={20} value={choice.seconds} onChange={(e) => set({ seconds: clampSeconds(Number(e.target.value)) })} style={{ width: 70 }} /></label>
        )}
      </div>
      <div className="small">기준 시안: <a href={p.referenceUrl} target="_blank" rel="noopener noreferrer">{p.name} 승인 방향 링크</a> <span className="muted">(관리자 개인 Library — 접근·실물 연동 미확인)</span></div>
      <pre aria-label="제작 지시문" className="small" style={{ whiteSpace: 'pre-wrap', maxHeight: 320, overflow: 'auto' }}>{directive}</pre>
      <label className="check small">
        <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmedFor(e.target.checked ? idInputs : null)} />
        제목·목적·핵심 메시지·대상에 환자 이름·연락처 등 식별정보가 없음을 확인했습니다(있으면 기획에서 먼저 삭제).
      </label>
      <div className="row-gap"><button type="button" className="btn btn-primary" onClick={() => void copy()}>지시문 복사</button></div>
    </Panel>
  );
}
