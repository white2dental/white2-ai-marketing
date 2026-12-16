import { describe, expect, it } from 'vitest';
import {
  CONCEPT_PRESETS, buildDirective, cardFlow, clampSeconds, parseSavedPreset, shortsFlow, type SavedPreset,
} from '../src/lib/studio/conceptPresets';
import { readFileSync } from 'node:fs';
import { draftKey, isDraftEditable, loadDraft, saveDraft } from '../src/lib/studio/conceptDraft';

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

describe('임시 초안(서버 미저장)', () => {
  const preset = (directive: string): SavedPreset => ({ concept: 'B', output: 'shorts', seconds: 18, directive, applied_at: '2026-12-16T00:00:00Z' });

  it('패널은 서버 기획 저장 RPC 를 호출하지 않는다', () => {
    const src = readFileSync(new URL('../src/modules/studio/ConceptPresetPanel.tsx', import.meta.url), 'utf8');
    expect(src).not.toMatch(/updatePlan|studioService|\.rpc\(/);
  });

  it('기획 저장과 초안 반영의 완료 순서를 바꿔도 사용자 문구와 반영본이 모두 보존된다', () => {
    const userConcept = { copy: ['사용자 최신 카피'], visual: '사용자 최신 시각' };
    for (const order of [['plan', 'draft'], ['draft', 'plan']] as const) {
      const storage = memoryDraftStorage();
      let server: Record<string, unknown> = { copy: ['예전 카피'], visual: '예전 시각' };
      const ops = {
        plan: () => { server = userConcept; },
        draft: () => expect(saveDraft(storage, 'c1', true, preset('고정본')).ok).toBe(true),
      };
      order.forEach((k) => ops[k]());
      expect(server).toEqual(userConcept);
      expect(server).not.toHaveProperty('preset');
      expect(loadDraft(storage, 'c1')?.directive).toBe('고정본');
    }
  });

  it('제작 단계 이후·권한 없음이면 반영이 거부되고 기존 반영본은 그대로', () => {
    const storage = memoryDraftStorage();
    expect(saveDraft(storage, 'c1', true, preset('처음')).ok).toBe(true);
    for (const stage of ['production', 'review', 'approved', 'published']) {
      const editable = isDraftEditable(stage, true);
      expect(editable).toBe(false);
      expect(saveDraft(storage, 'c1', editable, preset('바뀜'))).toEqual({ ok: false, reason: 'locked' });
    }
    expect(isDraftEditable('plan', false)).toBe(false);
    expect(loadDraft(storage, 'c1')?.directive).toBe('처음');
  });

  it('재진입 시 반영본 그대로, 콘텐츠별 분리', () => {
    const storage = memoryDraftStorage();
    const fixed = buildDirective({ concept: 'A', output: 'feed', topic: '첫 주제', purpose: 'p', pageCount: 3 });
    saveDraft(storage, 'c1', true, { concept: 'A', output: 'feed', directive: fixed, applied_at: '2026-12-16T01:00:00Z' });
    const later = buildDirective({ concept: 'A', output: 'feed', topic: '바뀐 주제', purpose: 'p', pageCount: 3 });
    expect(later).not.toBe(fixed);
    expect(loadDraft(storage, 'c1')?.directive).toBe(fixed);
    expect(loadDraft(storage, 'c2')).toBeNull();
    expect(storage.keys()).toEqual([draftKey('c1')]);
  });

  it('저장소 없음·손상 값은 안전하게 처리', () => {
    expect(saveDraft(null, 'c1', true, preset('x'))).toEqual({ ok: false, reason: 'storage_unavailable' });
    expect(loadDraft(null, 'c1')).toBeNull();
    const storage = memoryDraftStorage();
    storage.setItem(draftKey('c1'), '{깨진');
    expect(loadDraft(storage, 'c1')).toBeNull();
  });
});

describe('저장 형식 검사', () => {
  it('형식이 맞으면 읽고, 길이는 15~20초로 보정', () => {
    const v = { concept: 'B', output: 'shorts', seconds: 45, directive: 'x', applied_at: '2026-12-16T00:00:00Z' };
    expect(parseSavedPreset(v)).toEqual({ ...v, seconds: 20 });
  });
  it('형식이 맞지 않으면 null', () => {
    expect(parseSavedPreset(null)).toBeNull();
    expect(parseSavedPreset({ concept: 'C', output: 'feed', directive: 'x', applied_at: 'y' })).toBeNull();
    expect(parseSavedPreset('A')).toBeNull();
  });
});
