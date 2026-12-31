import { useState } from 'react';
import { NotConnectedBadge } from '../../components/ui/Badge';
import { CONTENT_TYPE_LABELS, label } from '../../lib/labels';
import type { ModelOption, PlatformOption } from '../../services/settingsService';
import type { Json } from '../../types/settings';
import {
  AGENT_API_FIELDS,
  AUTOMATION_LABELS,
  BUDGET_LIMIT_FIELDS,
  WORKER_FIELDS,
  WORKER_MODE_OPTIONS,
  missingBudgetLimits,
  CHANNEL_OPTIONS,
  COLLAB_FIELDS,
  DIGEST_OPTIONS,
  FREQUENCY_OPTIONS,
  GENERATION_FIELDS,
  QUALITY_WEIGHT_LABELS,
  ROOM_WORK_AGENTS,
  ROOM_WORK_ASSIGNMENTS,
  ROOM_WORK_TYPE_LABELS,
  SEVERITY_OPTIONS,
  SOURCE_TYPE_OPTIONS,
  STAGE_LABELS,
  getPath,
  isObject,
  setPath,
} from './settingSchema';

export interface FormRefs {
  platforms: PlatformOption[];
  models: ModelOption[];
}

interface Props {
  settingKey: string;
  value: Json;
  onChange: (v: Json) => void;
  refs: FormRefs;
}

/** 설정별 타입 입력 화면. 정의되지 않은 설정은 null 을 반환(호출부에서 JSON 편집으로 대체) */
export function SettingForm({ settingKey, value, onChange, refs }: Props) {
  const set = (path: string[], v: Json) => onChange(setPath(value, path, v));
  const obj = isObject(value) ? value : {};

  switch (settingKey) {
    case 'content.monthly_targets':
      return (
        <div className="form-grid">
          {Object.keys(obj).map((k) => (
            <NumberField key={k} label={label(CONTENT_TYPE_LABELS, k)} unit="건/월" min={0} max={10000} value={obj[k]} onChange={(n) => set([k], n)} />
          ))}
          <p className="muted small span-2">0 은 목표 미설정입니다.</p>
        </div>
      );

    case 'platform.model_assignments':
      return (
        <div className="table-scroll">
          <table className="data-table compact">
            <thead>
              <tr>
                <th>작업 단계</th>
                <th>플랫폼</th>
                <th>모델</th>
              </tr>
            </thead>
            <tbody>
              {Object.keys(obj).map((stage) => {
                const platform = getPath(value, [stage, 'platform']);
                const model = getPath(value, [stage, 'model']);
                return (
                  <tr key={stage}>
                    <td>{STAGE_LABELS[stage] ?? stage}</td>
                    <td>
                      <select
                        aria-label={`${STAGE_LABELS[stage] ?? stage} 플랫폼`}
                        value={typeof platform === 'string' ? platform : ''}
                        onChange={(e) => onChange(setPath(value, [stage], { ...(isObject(obj[stage]) ? obj[stage] : {}), platform: e.target.value || null, model: null }))}
                      >
                        <option value="">미지정</option>
                        {refs.platforms.map((p) => (
                          <option key={p.code} value={p.code}>
                            {p.name}
                          </option>
                        ))}
                        {typeof platform === 'string' && !refs.platforms.some((p) => p.code === platform) && <option value={platform}>{platform}</option>}
                      </select>
                    </td>
                    <td>
                      <ModelSelect
                        label={`${STAGE_LABELS[stage] ?? stage} 모델`}
                        platform={typeof platform === 'string' ? platform : null}
                        value={typeof model === 'string' ? model : null}
                        models={refs.models}
                        onChange={(m) => set([stage, 'model'], m)}
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p className="muted small">
            모델 목록은 AI 모델 정보(ai_models)에 등록된 항목입니다. 등록된 모델이 없으면 “직접 입력”으로 공급사 모델 ID 를 입력할 수 있습니다. 이 설정은 아직
            실제 생성 작업에 연결되지 않았습니다.
          </p>
        </div>
      );

    case 'quality.criteria': {
      const weights = isObject(obj.weights) ? obj.weights : {};
      const sum = Object.values(weights).reduce<number>((n, v) => n + (typeof v === 'number' ? v : 0), 0);
      return (
        <div className="form-grid">
          <SliderField label="통과 점수" min={0} max={100} value={obj.pass_score} onChange={(n) => set(['pass_score'], n)} unit="점" />
          <Toggle label="관리자 최종 승인 필수" checked={obj.require_admin_approval === true} onChange={(b) => set(['require_admin_approval'], b)} />
          <div className="span-2 sub-head">
            항목별 가중치 <span className={sum === 100 ? 'muted small' : 'text-critical small'}>합계 {sum} / 100</span>
          </div>
          {Object.keys(weights).map((k) => (
            <NumberField key={k} label={QUALITY_WEIGHT_LABELS[k] ?? k} unit="%" min={0} max={100} value={weights[k]} onChange={(n) => set(['weights', k], n)} />
          ))}
        </div>
      );
    }

    case 'budget.monthly_krw': {
      const byPlatform = isObject(obj.by_platform) ? obj.by_platform : {};
      return (
        <div className="form-grid">
          <MoneyField label="월 총 예산" value={obj.total} onChange={(n) => set(['total'], n)} />
          <SliderField label="경고 임계치" min={1} max={100} unit="%" value={obj.alert_threshold_pct} onChange={(n) => set(['alert_threshold_pct'], n)} />
          {[...new Set([...Object.keys(byPlatform), ...refs.platforms.map((p) => p.code)])].map((k) => (
            <MoneyField
              key={k}
              label={`${refs.platforms.find((p) => p.code === k)?.name ?? k} 한도`}
              value={byPlatform[k]}
              onChange={(n) => set(['by_platform', k], n)}
            />
          ))}
          <Toggle label="예산 초과 시 자동 중단" checked={obj.hard_stop_on_exceed === true} onChange={(b) => set(['hard_stop_on_exceed'], b)} />
          <p className="muted small span-2">0 은 미설정입니다. 비용 가드(자동 중단)는 아직 연결되지 않았습니다.</p>
        </div>
      );
    }

    case 'generation.limits':
      return (
        <div className="form-grid">
          {Object.keys(obj).map((k) => {
            const f = GENERATION_FIELDS[k] ?? { label: k, min: 0, max: 86400, unit: '' };
            return <NumberField key={k} label={f.label} unit={f.unit} min={f.min} max={f.max} value={obj[k]} onChange={(n) => set([k], n)} />;
          })}
        </div>
      );

    case 'monitoring.targets':
      return (
        <div className="form-grid">
          <SelectField label="기본 확인 주기" options={FREQUENCY_OPTIONS} value={obj.default_frequency} onChange={(v) => set(['default_frequency'], v)} />
          <div className="span-2">
            <div className="sub-head">모니터링 출처 유형</div>
            <ChoiceList
              options={SOURCE_TYPE_OPTIONS}
              value={Array.isArray(obj.source_types) ? (obj.source_types as string[]) : []}
              onChange={(list) => set(['source_types'], list)}
            />
          </div>
          <div className="span-2">
            <div className="sub-head">관심 키워드</div>
            <TextList value={Array.isArray(obj.keywords) ? (obj.keywords as string[]) : []} onChange={(list) => set(['keywords'], list)} max={100} />
          </div>
        </div>
      );

    case 'notification.policy':
      return (
        <div className="form-grid">
          <SelectField label="알림 최소 중요도" options={SEVERITY_OPTIONS} value={obj.min_severity} onChange={(v) => set(['min_severity'], v)} />
          <SelectField label="알림 주기" options={DIGEST_OPTIONS} value={obj.digest} onChange={(v) => set(['digest'], v)} />
          <fieldset className="span-2 check-group">
            <legend>발송 채널</legend>
            {Object.entries(CHANNEL_OPTIONS).map(([code, c]) => {
              const list = Array.isArray(obj.channels) ? (obj.channels as string[]) : [];
              return (
                <label key={code} className="check">
                  <input
                    type="checkbox"
                    checked={list.includes(code)}
                    onChange={(e) => set(['channels'], e.target.checked ? [...list, code] : list.filter((x) => x !== code))}
                  />{' '}
                  {c.label} {!c.connected && <NotConnectedBadge />}
                </label>
              );
            })}
          </fieldset>
        </div>
      );

    case 'automation.switches':
      return (
        <div className="form-grid">
          {Object.keys(obj).map((k) => (
            <Toggle key={k} label={AUTOMATION_LABELS[k] ?? k} checked={obj[k] === true} onChange={(b) => set([k], b)} />
          ))}
          <p className="muted small span-2">연결된 자동화가 없으면 켜도 동작하지 않습니다.</p>
        </div>
      );

    case 'collab.policy':
      return (
        <div className="form-grid">
          {(Object.keys(COLLAB_FIELDS) as (keyof typeof COLLAB_FIELDS)[]).map((k) => {
            const f = COLLAB_FIELDS[k];
            return <NumberField key={k} label={f.label} unit={f.unit} min={f.min} max={f.max} value={obj[k]} onChange={(n) => set([k], n)} />;
          })}
          <Toggle label="새 작업은 기본으로 관리자 승인 필요" checked={obj.default_requires_approval === true} onChange={(b) => set(['default_requires_approval'], b)} />
          <Toggle label="GPT·Claude 의 작업 등록 허용" checked={obj.allow_agent_task_creation === true} onChange={(b) => set(['allow_agent_task_creation'], b)} />
        </div>
      );

    case 'automation.worker':
      return (
        <div className="form-grid">
          <SelectField label="실행 모드" options={WORKER_MODE_OPTIONS} value={obj.mode} onChange={(v) => set(['mode'], v)} />
          <Toggle label="자동 실행 스위치 (실제 호출·정기 실행 허용)" checked={obj.enabled === true} onChange={(b) => set(['enabled'], b)} />
          <Toggle label="비상 정지" checked={obj.emergency_stop === true} onChange={(b) => set(['emergency_stop'], b)} />
          <Toggle label="다른 AI 결과 자동 검수" checked={obj.auto_review === true} onChange={(b) => set(['auto_review'], b)} />
          {(Object.keys(WORKER_FIELDS) as (keyof typeof WORKER_FIELDS)[]).map((k) => {
            const f = WORKER_FIELDS[k];
            return <NumberField key={k} label={f.label} unit={f.unit} min={f.min} max={f.max} value={obj[k]} onChange={(n) => set([k], n)} />;
          })}
          <p className="muted small span-2">
            모의 모드는 테스트 작업만 처리하고 비용이 없습니다. 실제 호출은 자동 실행 스위치·예산 한도·모델·API 키가 모두 설정돼야 동작합니다.
            1회 실행은 최대 50초이며, 남은 시간이 호출 1회보다 짧으면 다음 실행으로 미룹니다. 과금이 불확실하거나 결과가 기록되지 않은 호출이 있는 작업은 관리자 대사 전까지 자동 호출하지 않습니다.
            정기 실행 함수는 관리자 승인 전까지 배포되지 않습니다 <NotConnectedBadge />.
          </p>
        </div>
      );

    case 'automation.agent_api':
      return (
        <div className="form-grid">
          {(Object.keys(AGENT_API_FIELDS) as (keyof typeof AGENT_API_FIELDS)[]).map((k) => {
            const f = AGENT_API_FIELDS[k];
            return <NumberField key={k} label={f.label} unit={f.unit} min={f.min} max={f.max} value={obj[k]} onChange={(n) => set([k], n)} />;
          })}
          <Toggle label="검증된 신원 강제 (토큰 게이트웨이만 허용)" checked={obj.require_verified_identity === true} onChange={(b) => set(['require_verified_identity'], b)} />
          <p className="muted small span-2">강제를 켜면 Supabase 연동(MCP) 수동 세션의 agent_* 직접 호출이 차단됩니다. 두 AI 모두 토큰 경로로 옮긴 뒤 켜십시오.</p>
        </div>
      );

    case 'automation.ai_room':
      return (
        <div className="form-grid">
          <Toggle label="실제 AI 회의 (발언마다 비용 발생)" checked={obj.enabled === true} onChange={(b) => set(['enabled'], b)} />
          <MoneyField label="단톡방 월 한도" value={obj.monthly_krw} onChange={(n) => set(['monthly_krw'], n)} />
          <MoneyField label="회의 1번 한도" value={obj.per_meeting_krw} onChange={(n) => set(['per_meeting_krw'], n)} />
          <NumberField label="발언 1번 최대 길이" unit="토큰" min={500} max={8000} value={obj.max_output_tokens} onChange={(n) => set(['max_output_tokens'], n)} />
          <p className="muted small span-2">끄면 모의 회의입니다. "월 예산"의 Gemini 한도와 공통 예산 한도도 0보다 커야 합니다.</p>
        </div>
      );

    case 'automation.ai_room_work':
      return (
        <div className="form-grid">
          <Toggle label="단톡방에서 글 맡기기 (글쓰기·검수 비용 발생)" checked={obj.enabled === true} onChange={(b) => set(['enabled'], b)} />
          <NumberField label="작성 횟수 한도 (다시 쓰기 포함)" unit="회" min={1} max={3} value={obj.max_attempts} onChange={(n) => set(['max_attempts'], n)} />
          <SelectField label="담당 정하는 방식" options={ROOM_WORK_ASSIGNMENTS} value={obj.assignment} onChange={(v) => set(['assignment'], v)} />
          {Object.entries(ROOM_WORK_TYPE_LABELS).map(([k, l]) => (
            <SelectField key={k} label={`${l} 담당`} options={ROOM_WORK_AGENTS} value={getPath(obj, ['agents', k])} onChange={(v) => set(['agents', k], v)} />
          ))}
          <p className="muted small span-2">
            성적 기준은 최근 90일 검수가 양쪽 모두 5건 이상이고 평균이 5점 이상 높을 때만 바뀝니다. 단톡방에서 담당을 직접 고르면 그 선택이 우선합니다. Gemini에게 맡기려면 공동 작업실에서 참여를 켜고 워커 토큰을 등록해야 합니다.
          </p>
        </div>
      );
    case 'automation.room_production':
      return (
        <div className="form-grid">
          <Toggle label="회의에서 제작을 지시하면 바로 제작 시작 (비용 발생)" checked={obj.enabled === true} onChange={(b) => set(['enabled'], b)} />
          <p className="muted small span-2">제작·검수 비용은 자동 협업의 예산 한도 안에서만 듭니다. 게시 준비까지만 하며 실제 업로드는 <NotConnectedBadge />입니다. 끄면 단톡방의 버튼을 눌러야 시작합니다.</p>
        </div>
      );

    case 'budget.limits': {
      const missing = missingBudgetLimits(value);
      return (
        <div className="form-grid">
          {(Object.keys(BUDGET_LIMIT_FIELDS) as (keyof typeof BUDGET_LIMIT_FIELDS)[]).map((k) => (
            <MoneyField key={k} label={BUDGET_LIMIT_FIELDS[k]} value={obj[k]} onChange={(n) => set([k], n)} />
          ))}
          <NumberField label="환율 (1 USD)" unit="원" min={0} max={100000} value={obj.usd_krw_rate} onChange={(n) => set(['usd_krw_rate'], n)} />
          <p className="muted small span-2">
            {missing.length
              ? `미설정: ${missing.join(', ')} → 실제 유료 호출이 차단됩니다(0 = 미설정). 월 한도는 "월 예산" 설정을 사용합니다.`
              : '모든 한도가 설정되었습니다. 월 한도는 "월 예산" 설정을 함께 적용합니다.'}
          </p>
        </div>
      );
    }

    default:
      return null;
  }
}

function NumberField({ label: l, unit, min, max, value, onChange }: { label: string; unit?: string; min: number; max: number; value: Json | undefined; onChange: (n: number) => void }) {
  return (
    <label>
      {l}
      <span className="input-unit">
        <input
          type="number"
          inputMode="numeric"
          min={min}
          max={max}
          value={typeof value === 'number' ? value : ''}
          onChange={(e) => onChange(e.target.value === '' ? 0 : Number(e.target.value))}
        />
        {unit && <span className="unit">{unit}</span>}
      </span>
    </label>
  );
}

function MoneyField({ label: l, value, onChange }: { label: string; value: Json | undefined; onChange: (n: number) => void }) {
  const n = typeof value === 'number' ? value : 0;
  return (
    <label>
      {l}
      <span className="input-unit">
        <input
          inputMode="numeric"
          value={n.toLocaleString('ko-KR')}
          onChange={(e) => {
            const digits = e.target.value.replace(/[^0-9]/g, '');
            onChange(digits === '' ? 0 : Math.min(Number(digits), 1_000_000_000_000));
          }}
        />
        <span className="unit">원</span>
      </span>
    </label>
  );
}

function SliderField({ label: l, min, max, unit, value, onChange }: { label: string; min: number; max: number; unit: string; value: Json | undefined; onChange: (n: number) => void }) {
  const n = typeof value === 'number' ? value : min;
  return (
    <label>
      {l}
      <span className="slider-row">
        <input type="range" min={min} max={max} value={n} onChange={(e) => onChange(Number(e.target.value))} aria-label={`${l} 슬라이더`} />
        <input type="number" min={min} max={max} value={n} onChange={(e) => onChange(Number(e.target.value))} aria-label={`${l} 숫자`} />
        <span className="unit">{unit}</span>
      </span>
    </label>
  );
}

function Toggle({ label: l, checked, onChange }: { label: string; checked: boolean; onChange: (b: boolean) => void }) {
  return (
    <label className="toggle">
      <input type="checkbox" role="switch" aria-checked={checked} checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="toggle-track" aria-hidden="true" />
      <span>
        {l} <b>{checked ? 'ON' : 'OFF'}</b>
      </span>
    </label>
  );
}

function SelectField({ label: l, options, value, onChange }: { label: string; options: Record<string, string>; value: Json | undefined; onChange: (v: string) => void }) {
  const v = typeof value === 'string' ? value : '';
  return (
    <label>
      {l}
      <select value={v} onChange={(e) => onChange(e.target.value)}>
        {!(v in options) && <option value={v}>{v || '선택'}</option>}
        {Object.entries(options).map(([k, t]) => (
          <option key={k} value={k}>
            {t}
          </option>
        ))}
      </select>
    </label>
  );
}

/** 허용된 값 중에서 추가·삭제 */
function ChoiceList({ options, value, onChange }: { options: Record<string, string>; value: string[]; onChange: (v: string[]) => void }) {
  const remaining = Object.keys(options).filter((k) => !value.includes(k));
  return (
    <div className="chip-list">
      {value.map((v) => (
        <span key={v} className="chip">
          {options[v] ?? v}
          <button type="button" aria-label={`${options[v] ?? v} 삭제`} onClick={() => onChange(value.filter((x) => x !== v))}>
            ×
          </button>
        </span>
      ))}
      {remaining.length > 0 && (
        <select aria-label="출처 유형 추가" value="" onChange={(e) => e.target.value && onChange([...value, e.target.value])}>
          <option value="">+ 추가</option>
          {remaining.map((k) => (
            <option key={k} value={k}>
              {options[k]}
            </option>
          ))}
        </select>
      )}
      {value.length === 0 && <span className="muted small">선택된 항목 없음</span>}
    </div>
  );
}

/** 자유 입력 목록 (키워드) */
function TextList({ value, onChange, max }: { value: string[]; onChange: (v: string[]) => void; max: number }) {
  const [draft, setDraft] = useState('');
  const add = () => {
    const t = draft.trim();
    if (!t || t.length > 100 || value.includes(t) || value.length >= max) return;
    onChange([...value, t]);
    setDraft('');
  };
  return (
    <div className="chip-list">
      {value.map((v) => (
        <span key={v} className="chip">
          {v}
          <button type="button" aria-label={`${v} 삭제`} onClick={() => onChange(value.filter((x) => x !== v))}>
            ×
          </button>
        </span>
      ))}
      <input
        aria-label="키워드 입력"
        value={draft}
        maxLength={100}
        placeholder="키워드 입력 후 Enter"
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            add();
          }
        }}
      />
      <button type="button" className="btn btn-sm" onClick={add} disabled={!draft.trim() || value.length >= max}>
        추가
      </button>
    </div>
  );
}

function ModelSelect({
  label: l,
  platform,
  value,
  models,
  onChange,
}: {
  label: string;
  platform: string | null;
  value: string | null;
  models: ModelOption[];
  onChange: (v: string | null) => void;
}) {
  const options = models.filter((m) => !platform || m.platform_code === platform);
  const known = value == null || options.some((m) => m.model_code === value);
  const [custom, setCustom] = useState(!known);
  if (!platform) return <span className="muted small">플랫폼 먼저 선택</span>;
  return (
    <span className="row-gap">
      <select
        aria-label={l}
        value={custom ? '__custom' : (value ?? '')}
        onChange={(e) => {
          if (e.target.value === '__custom') {
            setCustom(true);
            return;
          }
          setCustom(false);
          onChange(e.target.value || null);
        }}
      >
        <option value="">미지정</option>
        {options.map((m) => (
          <option key={m.model_code} value={m.model_code}>
            {m.display_name}
            {m.is_enabled ? '' : ' (비활성)'}
          </option>
        ))}
        <option value="__custom">직접 입력…</option>
      </select>
      {custom && (
        <input aria-label={`${l} 직접 입력`} value={value ?? ''} maxLength={100} placeholder="공급사 모델 ID" onChange={(e) => onChange(e.target.value.trim() || null)} />
      )}
      {options.length === 0 && !custom && <span className="muted small">등록된 모델 없음</span>}
    </span>
  );
}
