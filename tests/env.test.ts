import { describe, expect, it } from 'vitest';
import { validatePublicEnv } from '../src/lib/env';

const b64url = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const fakeJwt = (role: string) => `${b64url({ alg: 'HS256' })}.${b64url({ role, iss: 'supabase' })}.c2lnbmF0dXJlLXRlc3Q`;

describe('validatePublicEnv', () => {
  it('blocks when variables are missing', () => {
    const r = validatePublicEnv({});
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.problems).toHaveLength(2);
      expect(r.fatal).toBe(false);
    }
  });

  it('accepts https url + anon key', () => {
    const r = validatePublicEnv({ VITE_SUPABASE_URL: 'https://abc.supabase.co', VITE_SUPABASE_ANON_KEY: fakeJwt('anon') });
    expect(r.ok).toBe(true);
  });

  it('accepts publishable key format', () => {
    const r = validatePublicEnv({ VITE_SUPABASE_URL: 'https://abc.supabase.co', VITE_SUPABASE_ANON_KEY: 'sb_publishable_abc123' });
    expect(r.ok).toBe(true);
  });

  it('rejects non-https url (except localhost)', () => {
    expect(validatePublicEnv({ VITE_SUPABASE_URL: 'http://abc.supabase.co', VITE_SUPABASE_ANON_KEY: 'x' }).ok).toBe(false);
    expect(validatePublicEnv({ VITE_SUPABASE_URL: 'http://127.0.0.1:54321', VITE_SUPABASE_ANON_KEY: 'x' }).ok).toBe(true);
  });

  it('fatally blocks service_role JWT in browser env', () => {
    const r = validatePublicEnv({ VITE_SUPABASE_URL: 'https://abc.supabase.co', VITE_SUPABASE_ANON_KEY: fakeJwt('service_role') });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.fatal).toBe(true);
  });

  it('fatally blocks sb_secret_ key in browser env', () => {
    const r = validatePublicEnv({ VITE_SUPABASE_URL: 'https://abc.supabase.co', VITE_SUPABASE_ANON_KEY: 'sb_secret_xyz' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.fatal).toBe(true);
  });
});
