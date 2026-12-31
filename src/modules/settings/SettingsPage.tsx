import { useCallback, useEffect, useState } from 'react';
import { hasMinRole, useAuth } from '../../auth/AuthContext';
import { Badge, NotConnectedBadge } from '../../components/ui/Badge';
import { EmptyState } from '../../components/ui/EmptyState';
import { Panel } from '../../components/ui/Panel';
import { fmtDateTime } from '../../lib/format';
import { ROLE_LABELS, ROLE_RANK, SETTING_CATEGORY_LABELS, label } from '../../lib/labels';
import { DataError, toDataError } from '../../services/errors';
import { listSettingHistory, listSettingRefs, listSettings, restoreSetting, updateSetting } from '../../services/settingsService';
import { fetchServerStatus, type ServerStatus } from '../../services/systemService';
import type { Json, SettingHistoryEntry, SystemSetting } from '../../types/settings';
import { MODULES, STATUS_LABELS } from '../registry';
import { TikTokPanel } from './TikTokPanel';
import { YouTubePanel } from './YouTubePanel';
import { YouTubeUploadPanel } from './YouTubeUploadPanel';
import { SettingForm, type FormRefs } from './SettingForm';
import { parseSettingInput } from './settingInput';
import { diffPaths, hasTypedEditor, validateSettingValue } from './settingSchema';

export function SettingsPage() {
  const [settings, setSettings] = useState<SystemSetting[] | null>(null);
  const [error, setError] = useState<DataError | null>(null);
  const [youtubeAuthRuns, setYoutubeAuthRuns] = useState(0);
  const onYoutubeAuth = useCallback(() => setYoutubeAuthRuns((n) => n + 1), []);
  const [refs, setRefs] = useState<FormRefs>({ platforms: [], models: [] });

  const load = useCallback(async () => {
    try {
      const [list, r] = await Promise.all([listSettings(), listSettingRefs().catch(() => ({ platforms: [], models: [] }))]);
      setSettings(list);
      setRefs(r);
      setError(null);
    } catch (e) {
      setError(e instanceof DataError ? e : toDataError(e));
    }
  }, []);

  useEffect(() => {
    // 최초 1회 로드 (비동기 결과로 상태 갱신)
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  const onSaved = (next: SystemSetting) =>
    setSettings((prev) => (prev ? prev.map((s) => (s.key === next.key ? { ...s, ...next } : s)) : prev));

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>운영 설정</h1>
          <p className="muted">
            항목별 입력 화면(숫자·선택·스위치·목록)으로 변경합니다. 모든 변경은 사유와 함께 이력으로 남고 이전 버전으로 복원할 수 있으며, 다른 관리자가 먼저 바꾼 경우 저장이 거부됩니다. 실제 자동화가 연결되지 않은 설정은 <b>미연동</b>으로 표시되며 값을
            바꿔도 동작에 영향을 주지 않습니다.
          </p>
        </div>
      </div>

      {error && (
        <div className={`alert ${error.kind === 'schema_missing' ? 'alert-warning' : 'alert-error'}`} role="alert">
          {error.message}
        </div>
      )}

      {settings == null && !error && <div className="loading">불러오는 중…</div>}
      {settings && settings.length === 0 && <EmptyState title="설정 항목 없음">마이그레이션의 기본값이 적용되지 않았습니다.</EmptyState>}
      {settings && settings.map((s) => <SettingCard key={s.key} setting={s} onSaved={onSaved} refs={refs} />)}

      <TikTokPanel />
      <YouTubePanel onFinished={onYoutubeAuth} />
      <YouTubeUploadPanel refresh={youtubeAuthRuns} />
      <ServerStatusPanel />
      <ModuleStatusPanel />
    </div>
  );
}

function SettingCard({ setting, onSaved, refs }: { setting: SystemSetting; onSaved: (s: SystemSetting) => void; refs: FormRefs }) {
  const { profile } = useAuth();
  const canEdit = hasMinRole(profile, ROLE_RANK[setting.min_role] ?? 999);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [draftValue, setDraftValue] = useState<Json>(setting.value);
  const typed = hasTypedEditor(setting.key);
  const [jsonMode, setJsonMode] = useState(!typed);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'error' | 'ok'; text: string } | null>(null);
  const [history, setHistory] = useState<SettingHistoryEntry[] | null>(null);
  const [showHistory, setShowHistory] = useState(false);

  async function loadHistory() {
    try {
      setHistory(await listSettingHistory(setting.key));
    } catch (e) {
      setMsg({ kind: 'error', text: (e instanceof DataError ? e : toDataError(e)).message });
    }
  }

  function startEdit() {
    setDraft(JSON.stringify(setting.value, null, 2));
    setDraftValue(setting.value);
    setJsonMode(!typed);
    setReason('');
    setMsg(null);
    setEditing(true);
  }

  function switchMode(toJson: boolean) {
    if (toJson) {
      setDraft(JSON.stringify(draftValue, null, 2));
      setJsonMode(true);
      return;
    }
    const parsed = parseSettingInput(draft, setting.value);
    if (!parsed.ok) {
      setMsg({ kind: 'error', text: parsed.error });
      return;
    }
    setDraftValue(parsed.value);
    setMsg(null);
    setJsonMode(false);
  }

  const currentDraft = (): { ok: true; value: Json } | { ok: false; error: string } =>
    jsonMode ? parseSettingInput(draft, setting.value) : parseSettingInput(JSON.stringify(draftValue), setting.value);

  async function save() {
    const parsed = currentDraft();
    if (!parsed.ok) {
      setMsg({ kind: 'error', text: parsed.error });
      return;
    }
    const invalid = validateSettingValue(setting.key, parsed.value);
    if (invalid) {
      setMsg({ kind: 'error', text: invalid });
      return;
    }
    if (diffPaths(setting.value, parsed.value).length === 0) {
      setMsg({ kind: 'error', text: '변경된 항목이 없습니다.' });
      return;
    }
    if (!reason.trim()) {
      setMsg({ kind: 'error', text: '변경 사유를 입력하십시오.' });
      return;
    }
    setBusy(true);
    try {
      const next = await updateSetting(setting.key, parsed.value, setting.version, reason.trim());
      onSaved(next);
      setEditing(false);
      setMsg({ kind: 'ok', text: `저장되었습니다 (v${next.version}).` });
      if (showHistory) await loadHistory();
    } catch (e) {
      setMsg({ kind: 'error', text: (e instanceof DataError ? e : toDataError(e)).message });
    } finally {
      setBusy(false);
    }
  }

  async function restore(version: number) {
    const why = window.prompt(`v${version} 설정으로 복원합니다. 복원 사유를 입력하십시오.`);
    if (!why || !why.trim()) return;
    setBusy(true);
    try {
      const next = await restoreSetting(setting.key, version, setting.version, why.trim());
      onSaved(next);
      setMsg({ kind: 'ok', text: `v${version} 값으로 복원되었습니다 (현재 v${next.version}).` });
      await loadHistory();
    } catch (e) {
      setMsg({ kind: 'error', text: (e instanceof DataError ? e : toDataError(e)).message });
    } finally {
      setBusy(false);
    }
  }

  async function toggleHistory() {
    const next = !showHistory;
    setShowHistory(next);
    if (next) await loadHistory();
  }

  return (
    <Panel
      title={setting.label_ko}
      subtitle={
        <>
          <code>{setting.key}</code> · {label(SETTING_CATEGORY_LABELS, setting.category)} · v{setting.version} · 최종 변경 {fmtDateTime(setting.updated_at)} ·
          변경 권한 {label(ROLE_LABELS, setting.min_role)} 이상
        </>
      }
      actions={
        <>
          {setting.is_integrated ? <Badge tone="good">연동됨</Badge> : <NotConnectedBadge />}
          <button className="btn btn-sm" onClick={() => void toggleHistory()}>
            {showHistory ? '이력 닫기' : '변경 이력'}
          </button>
          {canEdit && !editing && (
            <button className="btn btn-sm btn-primary" onClick={startEdit}>
              수정
            </button>
          )}
        </>
      }
    >
      {setting.description && <p className="muted small">{setting.description}</p>}
      {!setting.is_integrated && setting.integration_note && <p className="muted small">미연동 사유: {setting.integration_note}</p>}

      {editing ? (
        <div className="setting-editor">
          {typed && (
            <div className="row-gap">
              <div className="seg seg-sm" role="radiogroup" aria-label="편집 방식">
                <button type="button" role="radio" aria-checked={!jsonMode} className={`seg-btn ${!jsonMode ? 'on' : ''}`} onClick={() => switchMode(false)}>
                  입력 화면
                </button>
                <button type="button" role="radio" aria-checked={jsonMode} className={`seg-btn ${jsonMode ? 'on' : ''}`} onClick={() => switchMode(true)}>
                  JSON (고급)
                </button>
              </div>
            </div>
          )}
          {jsonMode ? (
            <label>
              값 (JSON)
              <textarea value={draft} onChange={(e) => setDraft(e.target.value)} rows={Math.min(16, draft.split('\n').length + 1)} spellCheck={false} />
            </label>
          ) : (
            <SettingForm settingKey={setting.key} value={draftValue} onChange={setDraftValue} refs={refs} />
          )}
          {!jsonMode && <ChangedSummary before={setting.value} after={draftValue} />}
          <label>
            변경 사유 (필수)
            <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} placeholder="예: 3월 카드뉴스 목표 상향" />
          </label>
          <div className="row-gap">
            <button className="btn btn-primary" disabled={busy} onClick={() => void save()}>
              {busy ? '저장 중…' : '저장'}
            </button>
            <button className="btn" disabled={busy} onClick={() => setEditing(false)}>
              취소
            </button>
          </div>
        </div>
      ) : (
        <pre className="json-view">{JSON.stringify(setting.value, null, 2)}</pre>
      )}

      {msg && (
        <div className={`alert ${msg.kind === 'ok' ? 'alert-success' : 'alert-error'}`} role="status">
          {msg.text}
        </div>
      )}

      {showHistory && (
        <div className="table-scroll">
          <table className="data-table compact">
            <thead>
              <tr>
                <th>버전</th>
                <th>유형</th>
                <th>변경 시각</th>
                <th>사유</th>
                <th>값</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {(history ?? []).map((h) => (
                <tr key={h.id}>
                  <td>v{h.version}</td>
                  <td>
                    {h.change_type === 'create' ? '최초' : h.change_type === 'restore' ? `복원(v${h.restored_from_version})` : '변경'}
                  </td>
                  <td className="nowrap">{fmtDateTime(h.changed_at)}</td>
                  <td>{h.change_reason ?? '—'}</td>
                  <td>
                    <code className="json-inline">{compactJson(h.new_value)}</code>
                  </td>
                  <td>
                    {canEdit && h.version !== setting.version && (
                      <button className="btn btn-sm" disabled={busy} onClick={() => void restore(h.version)}>
                        이 버전으로 복원
                      </button>
                    )}
                    {h.version === setting.version && <span className="muted small">현재</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

function ChangedSummary({ before, after }: { before: Json; after: Json }) {
  const changed = diffPaths(before, after);
  if (changed.length === 0) return <p className="muted small">변경된 항목 없음</p>;
  return (
    <p className="small">
      변경 항목 {changed.length}개: <code>{changed.slice(0, 8).join(', ')}</code>
      {changed.length > 8 ? ' …' : ''}
    </p>
  );
}

function compactJson(v: Json): string {
  const s = JSON.stringify(v);
  return s.length > 120 ? `${s.slice(0, 117)}…` : s;
}

function ServerStatusPanel() {
  const [status, setStatus] = useState<ServerStatus | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function check() {
    setBusy(true);
    setErr(null);
    try {
      setStatus(await fetchServerStatus());
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel
      title="서버 환경변수 상태"
      subtitle="Netlify Functions 환경변수의 설정 여부만 확인합니다. 값은 절대 반환하지 않습니다."
      actions={
        <button className="btn btn-sm" onClick={() => void check()} disabled={busy}>
          {busy ? '확인 중…' : '확인'}
        </button>
      }
    >
      {err && <div className="alert alert-warning">{err}</div>}
      {status ? (
        <table className="data-table compact">
          <tbody>
            {Object.entries(status.server_env).map(([k, v]) => (
              <tr key={k}>
                <td>
                  <code>{k}</code>
                </td>
                <td>{v ? <Badge tone="good">설정됨</Badge> : <NotConnectedBadge text="미설정" />}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        !err && <p className="muted small">확인 버튼을 누르면 서버 함수에 로그인 토큰을 전달해 상태를 조회합니다.</p>
      )}
    </Panel>
  );
}

function ModuleStatusPanel() {
  return (
    <Panel title="모듈 개발 현황" subtitle="docs/ROADMAP.md 와 동일한 기준">
      <div className="table-scroll">
        <table className="data-table compact">
          <thead>
            <tr>
              <th>No</th>
              <th>모듈</th>
              <th>상태</th>
              <th>Phase</th>
              <th>준비된 테이블</th>
            </tr>
          </thead>
          <tbody>
            {MODULES.map((m) => (
              <tr key={m.id}>
                <td>{m.no}</td>
                <td>
                  {m.nameKo} <span className="muted small">{m.name}</span>
                </td>
                <td>
                  <Badge tone={m.status === 'active' ? 'good' : m.status === 'partial' ? 'info' : 'offline'}>{STATUS_LABELS[m.status]}</Badge>
                </td>
                <td>P{m.phase}</td>
                <td className="small">{m.tables.length ? m.tables.join(', ') : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}
