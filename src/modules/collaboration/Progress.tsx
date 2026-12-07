/** 진행률 막대 + 숫자 (색만으로 의미를 전달하지 않도록 숫자 병기) */
export function Progress({ pct }: { pct: number }) {
  return (
    <span className="progress" title={`${pct}%`}>
      <span className="progress-bar" aria-hidden="true">
        <span style={{ width: `${Math.max(0, Math.min(100, pct))}%` }} />
      </span>
      <span className="progress-num">{pct}%</span>
    </span>
  );
}
