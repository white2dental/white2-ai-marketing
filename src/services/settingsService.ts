import { requireSupabase } from '../lib/supabase';
import type { Json, SettingHistoryEntry, SystemSetting } from '../types/settings';
import { toDataError } from './errors';

/** 화면 표시 순서 (운영 흐름 순) */
const CATEGORY_ORDER = ['content', 'platform', 'quality', 'budget', 'generation', 'monitoring', 'notification', 'automation', 'general'];
const categoryRank = (c: string) => {
  const i = CATEGORY_ORDER.indexOf(c);
  return i === -1 ? CATEGORY_ORDER.length : i;
};

const SETTING_COLUMNS =
  'key, category, label_ko, description, value, is_integrated, integration_note, min_role, version, updated_by, updated_at';

export async function listSettings(): Promise<SystemSetting[]> {
  const { data, error } = await requireSupabase()
    .from('system_settings')
    .select(SETTING_COLUMNS)
    .order('category')
    .order('key');
  if (error) throw toDataError(error);
  return ((data ?? []) as SystemSetting[]).sort(
    (a, b) => categoryRank(a.category) - categoryRank(b.category) || a.key.localeCompare(b.key),
  );
}

export async function listSettingHistory(key: string, limit = 20): Promise<SettingHistoryEntry[]> {
  const { data, error } = await requireSupabase()
    .from('setting_history')
    .select('id, setting_key, version, old_value, new_value, change_type, restored_from_version, change_reason, changed_by, changed_at')
    .eq('setting_key', key)
    .order('version', { ascending: false })
    .limit(limit);
  if (error) throw toDataError(error);
  return (data ?? []) as SettingHistoryEntry[];
}

export async function updateSetting(key: string, value: Json, expectedVersion: number, reason: string): Promise<SystemSetting> {
  const { data, error } = await requireSupabase().rpc('update_setting', {
    p_key: key,
    p_value: value,
    p_expected_version: expectedVersion,
    p_reason: reason,
  });
  if (error) throw toDataError(error);
  return data as SystemSetting;
}

export async function restoreSetting(key: string, version: number, expectedVersion: number, reason: string): Promise<SystemSetting> {
  const { data, error } = await requireSupabase().rpc('restore_setting', {
    p_key: key,
    p_version: version,
    p_expected_version: expectedVersion,
    p_reason: reason,
  });
  if (error) throw toDataError(error);
  return data as SystemSetting;
}
