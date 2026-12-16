import { describe, expect, it } from 'vitest';
import {
  CONCEPT_PRESETS, buildDirective, cardFlow, clampSeconds, mergePreset, readSavedPreset, shortsFlow, type SavedPreset,
} from '../src/lib/studio/conceptPresets';

const base = { topic: '잇몸 출혈이 계속될 때', purpose: '올바른 칫솔질 안내', pageCount: 4 };

describe('A/B 콘셉트 지시문', () => {
  it('A 오브젝트형 피드: 4:5, 질문→핵심→관리법 다장 구성, 인물 실사 제외', () => {
    const t = buildDirective({ ...base, concept: 'A', output: 'feed' });
    expect(t).toContain('A 오브젝트형');
    expect(t).toContain('1080×1350');
    expect(t).toContain('1장: 질문(Hook)');
    expect(t).toContain('4장: 관리법·정리');
    expect(t).toContain('인물 실사');
    expect(t).toContain(CONCEPT_PRESETS.A.referenceUrl);
    expect(t).toContain('접근·실물 연동 미확인');
  });
  it('B 캐릭터형 숏폼: 9:16, Hook→의미/원인→실천→정리, 고딕 서체 후보', () => {
    const t = buildDirective({ ...base, concept: 'B', output: 'shorts', seconds: 20 });
    expect(t).toContain('1080×1920');
    expect(t).toMatch(/0~3초: Hook/);
    expect(t).toContain('16~20초: 정리');
    expect(t).toContain('Pretendard');
    expect(t).toContain('유아용 둥근 글꼴');
  });
  it('공통 원칙: 과장·치료 효과 단정 금지, 개인정보 금지, 자막 후편집', () => {
    const t = buildDirective({ ...base, concept: 'A', output: 'feed', pageCount: 1 });
    expect(t).toContain('치료 효과 단정');
    expect(t).toContain('개인정보');
    expect(t).toContain('후편집');
    expect(t).toContain('[구성] 단장');
  });
  it('카드·숏폼 구성 경계', () => {
    expect(cardFlow(1)).toHaveLength(1);
    expect(cardFlow(2)).toEqual(['1장: 질문(Hook)', '2장: 핵심 정보 + 관리법']);
    expect(cardFlow(5)).toHaveLength(5);
    expect(clampSeconds(undefined)).toBe(18);
    expect(clampSeconds(3)).toBe(10);
    expect(clampSeconds(999)).toBe(60);
    expect(shortsFlow(15).at(-1)).toMatch(/~15초: 정리$/);
  });
});

describe('저장 형식(concept.preset)', () => {
  const preset: SavedPreset = { concept: 'B', output: 'feed', directive: 'x', applied_at: '2026-12-16T00:00:00Z' };
  it('사용자 작성 copy·visual 은 보존하고 preset 만 교체', () => {
    const merged = mergePreset({ copy: ['사용자 카피'], visual: '사용자 시각', preset: { concept: 'A' } }, preset);
    expect(merged.copy).toEqual(['사용자 카피']);
    expect(merged.visual).toBe('사용자 시각');
    expect(readSavedPreset(merged)).toEqual({ ...preset, seconds: undefined });
  });
  it('형식이 맞지 않으면 null', () => {
    expect(readSavedPreset(null)).toBeNull();
    expect(readSavedPreset({ preset: { concept: 'C', output: 'feed', directive: 'x', applied_at: 'y' } })).toBeNull();
    expect(readSavedPreset({ preset: 'A' })).toBeNull();
  });
});
