export type ViewMode = 'chart' | 'table';

export function ViewToggle({ value, onChange }: { value: ViewMode; onChange: (v: ViewMode) => void }) {
  return (
    <div className="seg seg-sm" role="radiogroup" aria-label="보기 방식">
      <button role="radio" aria-checked={value === 'chart'} className={`seg-btn ${value === 'chart' ? 'on' : ''}`} onClick={() => onChange('chart')}>
        그래프
      </button>
      <button role="radio" aria-checked={value === 'table'} className={`seg-btn ${value === 'table' ? 'on' : ''}`} onClick={() => onChange('table')}>
        표
      </button>
    </div>
  );
}
