import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CONCEPT_PRESETS, buildDirective, cardFlow, clampSeconds, sessionChoice, shortsFlow } from '../src/lib/studio/conceptPresets';

const base = { topic: '잇몸 출혈이 계속될 때', purpose: '올바른 칫솔질 안내', pageCount: 4 };
const has = (t: string, xs: string[]) => xs.forEach((x) => expect(t).toContain(x));

describe('A/B 콘셉트 지시문', () => {
  it('A 피드 4:5 다장·B 숏폼 9:16·공통 원칙', () => {
    has(buildDirective({ ...base, concept: 'A', output: 'feed' }), ['A 오브젝트형', '1080×1350', '1장: 질문(Hook)', '4장: 관리법·정리', '인물 실사', CONCEPT_PRESETS.A.referenceUrl, '접근·실물 연동 미확인']);
    has(buildDirective({ ...base, concept: 'B', output: 'shorts', seconds: 20 }), ['1080×1920', '0~3초: Hook', '16~20초: 정리', 'Pretendard', '유아용 둥근 글꼴']);
    has(buildDirective({ ...base, concept: 'A', output: 'feed', pageCount: 1 }), ['치료 효과 단정', '개인정보', '후편집', '[구성] 단장']);
  });
  it('카드·숏폼 구성 경계(숏폼 15~20초)', () => {
    expect(cardFlow(1)).toHaveLength(1);
    expect(cardFlow(2)).toEqual(['1장: 질문(Hook)', '2장: 핵심 정보 + 관리법·정리']);
    expect(cardFlow(5)).toHaveLength(5);
    expect([clampSeconds(undefined), clampSeconds(3), clampSeconds(999), clampSeconds(Number.NaN)]).toEqual([18, 15, 20, 18]);
    expect(shortsFlow(15).at(-1)).toBe('12~15초: 정리');
    expect(shortsFlow(60).at(-1)).toMatch(/~20초: 정리$/);
  });
});

describe('세션 내 선택(서버·브라우저 저장소 미사용, 계정·콘텐츠 격리)', () => {
  it('계정·콘텐츠별로 분리되고 로그인 없으면 보관하지 않는다', () => {
    sessionChoice.clear();
    sessionChoice.set('u1', 'c1', { concept: 'B', output: 'shorts', seconds: 45 });
    sessionChoice.set(null, 'c1', { concept: 'A', output: 'feed', seconds: 18 });
    expect(sessionChoice.get('u1', 'c1')).toEqual({ concept: 'B', output: 'shorts', seconds: 20 });
    expect(sessionChoice.get('u2', 'c1')).toBeNull();
    expect(sessionChoice.get('u1', 'c2')).toBeNull();
    expect(sessionChoice.get(null, 'c1')).toBeNull();
  });
  it('패널은 서버 저장 RPC·브라우저 저장소를 쓰지 않고 계정·콘텐츠 key 로 재마운트한다', () => {
    const src = readFileSync(new URL('../src/modules/studio/ConceptPresetPanel.tsx', import.meta.url), 'utf8');
    expect(src).not.toMatch(/updatePlan|studioService|\.rpc\(|localStorage|sessionStorage/);
    expect(src).toContain('key={`${uid}:${props.contentId}`}');
    expect(readFileSync(new URL('../src/modules/studio/StudioDetailPage.tsx', import.meta.url), 'utf8')).toContain('<BriefTab key={`${profile?.user_id}:${d.content.id}`}');
  });
});
