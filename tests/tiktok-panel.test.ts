import { createElement as h } from 'react';
// @ts-expect-error 타입 없음
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AuthContext, type AuthState } from '../src/auth/AuthContext';
import { ROLE_RANK } from '../src/lib/labels';
import { TikTokPanel } from '../src/modules/settings/TikTokPanel';

vi.mock('../src/lib/supabase', () => ({ requireSupabase: () => ({ auth: { getSession: async () => ({ data: { session: { access_token: 't' } } }) } }) }));
const conn = (hours: number) => ({
  approved: true, display_name: '시험계정', scopes: ['user.info.basic'], connected_at: '2026-12-24T00:00:00Z',
  access_expires_at: new Date(Date.now() + hours * 3.6e6).toISOString(), refresh_expires_at: '2027-12-24T00:00:00Z',
});
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', { location: { search: '?tiktok=connected' } });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function show(role: 'editor' | 'admin', reply?: Response): Promise<string> {
  vi.stubGlobal('fetch', vi.fn(async () => reply));
  const value = { profile: { role, role_rank: ROLE_RANK[role], is_active: true } } as unknown as AuthState;
  const box: { r?: { root: { findAllByType: (t: string) => { props: { onClick: () => void } }[] }; toJSON: () => unknown } } = {};
  await act(async () => { box.r = create(h(AuthContext.Provider, { value }, h(TikTokPanel))); });
  if (reply) await act(async () => { box.r!.root.findAllByType('button')[0].props.onClick(); });
  return JSON.stringify(box.r!.toJSON());
}
const status = (configured: boolean, connection: unknown, rejected: unknown = null) => Response.json({ ok: true, configured, redirect_uri: 'https://x.example/cb', connection, rejected });

it('editor 에게는 보이지 않고, 주소의 결과 값만으로 연결됨을 표시하지 않는다', async () => {
  expect(await show('editor')).toBe('null');
  expect(await show('admin')).not.toContain('계정 확인됨');
});
it('설정·계정·만료 상태를 구분한다', async () => {
  const none = await show('admin', status(false, null));
  expect(none).toContain('미연동');
  expect(none).not.toContain('TikTok 인증 시작');
  expect(await show('admin', status(true, null))).toContain('TikTok 인증 시작');
  expect(await show('admin', status(true, conn(1)))).toContain('계정 확인됨');
  expect(await show('admin', status(true, conn(-1)))).toContain('접근 토큰 만료');
  const other = await show('admin', status(true, { ...conn(1), approved: false }));
  expect(other).toContain('현재 승인된 계정이 아님');
  expect(other).not.toContain('계정 확인됨');
  const rejected = await show('admin', status(true, null, { open_id: 'oid2', display_name: '시험계정', at: '2026-12-24T00:00:00Z' }));
  expect(rejected).toContain('oid2');
  expect(rejected).toContain('미연동');
  expect(await show('admin', Response.json({ ok: false, error: 'STORE_UNAVAILABLE' }, { status: 502 }))).toContain('저장소를 사용할 수 없습니다');
});
