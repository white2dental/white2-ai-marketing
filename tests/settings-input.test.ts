import { describe, expect, it } from 'vitest';
import { parseSettingInput } from '../src/modules/settings/settingInput';

describe('parseSettingInput', () => {
  const current = { max_retries: 2, max_generations_per_item: 3 };

  it('accepts valid object with same keys', () => {
    const r = parseSettingInput('{"max_retries":1,"max_generations_per_item":3}', current);
    expect(r.ok).toBe(true);
  });

  it('allows adding new keys', () => {
    expect(parseSettingInput('{"max_retries":1,"max_generations_per_item":3,"x":1}', current).ok).toBe(true);
  });

  it('rejects invalid JSON', () => {
    expect(parseSettingInput('{max_retries:1}', current).ok).toBe(false);
  });

  it('rejects type change', () => {
    expect(parseSettingInput('[1,2]', current).ok).toBe(false);
  });

  it('rejects missing existing keys', () => {
    const r = parseSettingInput('{"max_retries":1}', current);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('max_generations_per_item');
  });
});
