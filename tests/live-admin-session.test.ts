import { describe, expect, it } from 'vitest';
import { checkLiveSession } from '../src/auth/liveSession';

describe('live administrator authentication', () => {
  it('accepts the same user with a live session', async () => {
    expect(await checkLiveSession('admin', async () => ({ data: { user: { id: 'admin' } }, error: null }))).toBe('valid');
  });
  it('rejects a still-cached JWT whose Supabase session has been removed', async () => {
    expect(await checkLiveSession('admin', async () => ({ data: { user: null }, error: { status: 403, code: 'session_not_found' } }))).toBe('invalid');
  });
  it('rejects unauthorized and mismatched identities', async () => {
    expect(await checkLiveSession('admin', async () => ({ data: { user: null }, error: { status: 401 } }))).toBe('invalid');
    expect(await checkLiveSession('admin', async () => ({ data: { user: { id: 'other' } }, error: null }))).toBe('invalid');
    expect(await checkLiveSession('admin', async () => ({ data: { user: null }, error: null }))).toBe('invalid');
  });
  it('does not treat a temporary provider outage as session revocation', async () => {
    expect(await checkLiveSession('admin', async () => ({ data: { user: null }, error: { status: 503 } }))).toBe('unreachable');
    expect(await checkLiveSession('admin', async () => { throw new Error('network'); })).toBe('unreachable');
  });
});
