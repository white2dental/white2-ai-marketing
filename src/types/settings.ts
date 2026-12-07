export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

export interface SystemSetting {
  key: string;
  category: string;
  label_ko: string;
  description: string | null;
  value: Json;
  is_integrated: boolean;
  integration_note: string | null;
  min_role: 'owner' | 'admin' | 'editor' | 'viewer';
  version: number;
  updated_by: string | null;
  updated_at: string;
}

export interface SettingHistoryEntry {
  id: number;
  setting_key: string;
  version: number;
  old_value: Json | null;
  new_value: Json;
  change_type: 'create' | 'update' | 'restore';
  restored_from_version: number | null;
  change_reason: string | null;
  changed_by: string | null;
  changed_at: string;
}

export interface AdminProfile {
  user_id: string;
  email: string;
  display_name: string | null;
  role: 'owner' | 'admin' | 'editor' | 'viewer';
  role_name_ko: string;
  role_rank: number;
  is_active: boolean;
}
