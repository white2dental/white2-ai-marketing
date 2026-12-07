import { requireSupabase } from '../lib/supabase';
import type { Json, SettingHistoryEntry, SystemSetting } from '../types/settings';
import { toDataError } from './errors';

/** 화면 표시 순서 (운영 흐름 순) */
const CATEGORY_ORDER = ['content', 'platform', 'quality', 'budget', 'generation', 'monitoring', 'notification', 'automation', 'collaboration', 'general'];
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

export interface PlatformOption {
  code: string;
  name: string;
}
export interface ModelOption {
  model_code: string;
  display_name: string;
  is_enabled: boolean;
  platform_code: string | null;
}

/** 설정 입력 화면의 선택 메뉴용 (실패해도 설정 편집은 가능하도록 빈 목록 반환) */
export async function listSettingRefs(): Promise<{ platforms: PlatformOption[]; models: ModelOption[] }> {
  const sb = requireSupabase();
  const [p, m] = await Promise.all([
    sb.from('ai_platforms').select('code, name').order('name'),
    sb.from('ai_models').select('model_code, display_name, is_enabled, ai_platforms(code)').order('display_name'),
  ]);
  const platforms = p.error ? [] : ((p.data ?? []) as PlatformOption[]);
  const models = m.error
    ? []
    : ((m.data ?? []) as unknown as { model_code: string; display_name: string; is_enabled: boolean; ai_platforms: { code: string } | null }[]).map(
        (r) => ({ model_code: r.model_code, display_name: r.display_name, is_enabled: r.is_enabled, platform_code: r.ai_platforms?.code ?? null }),
      );
  return { platforms, models };
}
