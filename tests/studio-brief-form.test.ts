import { createElement as h } from 'react';
// @ts-expect-error 타입 없음
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import { BriefForm } from '../src/modules/studio/BriefForm';

const m = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock('../src/lib/supabase', () => ({ requireSupabase: () => m }));

it('실제 폼 제출: 기본 → 일반, 체크 → 시험, 해제 → 일반 의뢰 RPC', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const onCreated = vi.fn();
  let view = null as ReturnType<typeof create>;
  m.rpc.mockResolvedValue({ data: { content_id: 'c-9' } });
  await act(async () => { view = create(h(BriefForm, { onCreated, onLateResult: vi.fn(), onDirty: vi.fn() })); });
  const submit = () => act(async () => view.root.findByType('form').props.onSubmit({ preventDefault: vi.fn() }));
  await submit();
  for (const checked of [true, false]) {
    await act(async () => view.root.findAllByProps({ type: 'checkbox' }).at(-1).props.onChange({ target: { checked } }));
    await submit();
  }
  const p_brief = expect.objectContaining({ deliverable: 'ad_image', delivery_formats: ['png', 'svg'] });
  expect(m.rpc.mock.calls).toEqual(['studio_create', 'studio_create_test', 'studio_create'].map((fn) => [fn, { p_brief }]));
  expect(onCreated.mock.calls).toEqual(Array(3).fill(['c-9']));
});
