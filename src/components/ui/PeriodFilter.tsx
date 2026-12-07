import {
  BUCKET_LABELS,
  PRESET_LABELS,
  computeRange,
  describeRange,
  suggestBucket,
  toYmd,
  type Bucket,
  type PeriodPreset,
  type PeriodState,
} from '../../lib/period';

const PRESETS: PeriodPreset[] = ['today', '7d', '30d', '90d', 'this_month', 'last_month', 'this_year', 'custom'];
const BUCKETS: Bucket[] = ['day', 'week', 'month'];

export function PeriodFilter({
  value,
  onChange,
  error,
}: {
  value: PeriodState;
  onChange: (next: PeriodState) => void;
  error?: string | null;
}) {
  const range = computeRange(value);

  function setPreset(preset: PeriodPreset) {
    const next: PeriodState = { ...value, preset };
    if (preset === 'custom' && !value.customFrom) {
      next.customFrom = toYmd(range.from);
      next.customTo = toYmd(new Date(range.to.getTime() - 1));
    }
    next.bucket = suggestBucket(computeRange(next));
    onChange(next);
  }

  return (
    <div className="filter-bar" role="group" aria-label="기간 필터">
      <div className="seg" role="radiogroup" aria-label="기간">
        {PRESETS.map((p) => (
          <button
            key={p}
            role="radio"
            aria-checked={value.preset === p}
            className={`seg-btn ${value.preset === p ? 'on' : ''}`}
            onClick={() => setPreset(p)}
          >
            {PRESET_LABELS[p]}
          </button>
        ))}
      </div>
      {value.preset === 'custom' && (
        <div className="custom-range">
          <input
            type="date"
            aria-label="시작일"
            value={value.customFrom ?? ''}
            onChange={(e) => onChange({ ...value, customFrom: e.target.value })}
          />
          <span>~</span>
          <input
            type="date"
            aria-label="종료일"
            value={value.customTo ?? ''}
            onChange={(e) => onChange({ ...value, customTo: e.target.value })}
          />
        </div>
      )}
      <div className="seg" role="radiogroup" aria-label="집계 단위">
        {BUCKETS.map((b) => (
          <button
            key={b}
            role="radio"
            aria-checked={value.bucket === b}
            className={`seg-btn ${value.bucket === b ? 'on' : ''}`}
            onClick={() => onChange({ ...value, bucket: b })}
          >
            {BUCKET_LABELS[b]}
          </button>
        ))}
      </div>
      <div className="filter-range muted">{describeRange(range)} (KST)</div>
      {error && <div className="filter-error" role="alert">{error}</div>}
    </div>
  );
}
