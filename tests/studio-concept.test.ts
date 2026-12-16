import { describe, expect, it } from 'vitest';
import {
  CONCEPT_PRESETS, buildDirective, cardFlow, clampSeconds, shortsFlow,
} from '../src/lib/studio/conceptPresets';
import { readFileSync } from 'node:fs';
import { draftKey, isDraftEditable, loadDraft, parseDraft, saveDraft, type ConceptDraft } from '../src/lib/studio/conceptDraft';

const memoryDraftStorage = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), keys: () => [...m.keys()] };
};

const base = { topic: '잇몸 출혈이 계속될 때', purpose: '올바른 칫솔질 안내', pageCount: 4 };

describe('A/B 콘셉트 지시문', () => {
  it('A 피드 4:5 다장·B 숏폼 9:16·공통 원칙', () => {
    const has = (t: string, xs: string[]) => xs.forEach((x) => expect(t).toContain(x));
    has(buildDirective({ ...base, concept: 'A', output: 'feed' }), ['A 오브젝트형', '1080×1350', '1장: 질문(Hook)', '4장: 관리법·정리', '인물 실사', CONCEPT_PRESETS.A.referenceUrl, '접근·실물 연동 미확인']);
    has(buildDirective({ ...base, concept: 'B', output: 'shorts', seconds: 20 }), ['1080×1920', '0~3초: Hook', '16~20초: 정리', 'Pretendard', '유아용 둥근 글꼴']);
    has(buildDirective({ ...base, concept: 'A', output: 'feed', pageCount: 1 }), ['치료 효과 단정', '개인정보', '후편집', '[구성] 단장']);
  });
  it('카드·숏폼 구성 경계', () => {
    expect(cardFlow(1)).toHaveLength(1);
    expect(cardFlow(2)).toEqual(['1장: 질문(Hook)', '2장: 핵심 정보 + 관리법']);
    expect(cardFlow(5)).toHaveLength(5);
    expect(clampSeconds(undefined)).toBe(18);
    expect(clampSeconds(3)).toBe(15);
    expect(clampSeconds(999)).toBe(20);
    expect(clampSeconds(Number.NaN)).toBe(18);
    expect(shortsFlow(15).at(-1)).toMatch(/~15초: 정리$/);
    expect(shortsFlow(60).at(-1)).toMatch(/~20초: 정리$/);
  });
});

describe('임시 초안(서버 미저장·계정별·선택값만)', () => {
  const sel: ConceptDraft = { concept: 'B', output: 'shorts', seconds: 18, applied_at: '2026-12-16T00:00:00Z' };
  const ok = { editable: true, confirmed: true };

  it('패널은 서버 기획 저장 RPC 를 호출하지 않는다', () => {
    const src = readFileSync(new URL('../src/modules/studio/ConceptPresetPanel.tsx', import.meta.url), 'utf8');
    expect(src).not.toMatch(/updatePlan|studioService|\.rpc\(/);
  });

  it('선택값만 계정별로 저장, 이전 공용 형식은 삭제', () => {
    const storage = memoryDraftStorage();
    storage.setItem('w2.studio.conceptDraft.v1:c1', '{"directive":"옛 전문"}');
    expect(saveDraft(storage, 'u1', 'c1', ok, { ...sel, directive: '가상 주제' } as ConceptDraft).ok).toBe(true);
    expect(JSON.parse(storage.getItem(draftKey('u1', 'c1'))!)).toEqual(sel);
    expect(loadDraft(storage, 'u2', 'c1')).toBeNull();
    expect(loadDraft(storage, null, 'c1')).toBeNull();
    expect(loadDraft(storage, 'u1', 'c2')).toBeNull();
    expect(loadDraft(storage, 'u1', 'c1')).toEqual(sel);
    expect(storage.keys()).toEqual([draftKey('u1', 'c1')]);
  });

  it('식별정보 확인 전·제작 단계 이후·권한 없음·저장소 없음은 거부, 기존 반영본 유지', () => {
    const storage = memoryDraftStorage();
    expect(saveDraft(storage, 'u1', 'c1', { editable: true, confirmed: false }, sel)).toEqual({ ok: false, reason: 'unconfirmed' });
    saveDraft(storage, 'u1', 'c1', ok, sel);
    for (const stage of ['production', 'review', 'approved']) {
      expect(saveDraft(storage, 'u1', 'c1', { editable: isDraftEditable(stage, true), confirmed: true }, { ...sel, concept: 'A' }).ok).toBe(false);
    }
    expect(isDraftEditable('plan', false)).toBe(false);
    expect(loadDraft(storage, 'u1', 'c1')?.concept).toBe('B');
    expect(saveDraft(null, 'u1', 'c1', ok, sel)).toEqual({ ok: false, reason: 'storage_unavailable' });
    storage.setItem(draftKey('u1', 'c1'), '{깨진');
    expect(loadDraft(storage, 'u1', 'c1')).toBeNull();
    expect(parseDraft({ ...sel, seconds: 45 })?.seconds).toBe(20);
    expect(parseDraft({ ...sel, concept: 'C' })).toBeNull();
  });
});
