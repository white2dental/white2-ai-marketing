import { Bar, Line } from 'react-chartjs-2';
import type { ChartOptions } from 'chart.js';
import './setup';
import { INK } from './palette';

export interface Series {
  label: string;
  color: string;
  data: (number | null)[];
}

const baseScales = (yMax?: number, ySuffix = '') => ({
  x: {
    grid: { display: false },
    border: { color: INK.grid },
    ticks: { maxRotation: 0, autoSkip: true, maxTicksLimit: 12 },
  },
  y: {
    beginAtZero: true,
    max: yMax,
    grid: { color: INK.grid },
    border: { display: false },
    ticks: {
      precision: 0,
      callback: (v: string | number) => `${Number(v).toLocaleString('ko-KR')}${ySuffix}`,
    },
  },
});

export function LineChart({
  labels,
  series,
  yMax,
  ySuffix,
  height = 240,
  ariaLabel,
}: {
  labels: string[];
  series: Series[];
  yMax?: number;
  ySuffix?: string;
  height?: number;
  ariaLabel: string;
}) {
  const options: ChartOptions<'line'> = {
    interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: { display: series.length > 1, position: 'top', align: 'end' },
      tooltip: {
        callbacks: {
          label: (ctx) =>
            `${ctx.dataset.label}: ${ctx.parsed.y == null ? '데이터 없음' : ctx.parsed.y.toLocaleString('ko-KR')}${ySuffix ?? ''}`,
        },
      },
    },
    scales: baseScales(yMax, ySuffix),
    elements: { line: { borderWidth: 2, tension: 0 }, point: { radius: 3, hoverRadius: 5 } },
    spanGaps: false,
  };
  return (
    <div style={{ height }} role="img" aria-label={ariaLabel}>
      <Line
        options={options}
        data={{
          labels,
          datasets: series.map((s) => ({
            label: s.label,
            data: s.data,
            borderColor: s.color,
            backgroundColor: s.color,
            pointBackgroundColor: s.color,
            pointBorderColor: INK.surface,
            pointBorderWidth: 2,
          })),
        }}
      />
    </div>
  );
}

export function BarChart({
  labels,
  series,
  horizontal = false,
  ySuffix,
  yMax,
  height = 240,
  ariaLabel,
  colorsPerBar,
}: {
  labels: string[];
  series: Series[];
  horizontal?: boolean;
  ySuffix?: string;
  yMax?: number;
  height?: number;
  ariaLabel: string;
  /** 단일 시리즈에서 막대별 고정 색상(엔티티 색상) */
  colorsPerBar?: string[];
}) {
  const scales = baseScales(yMax, ySuffix);
  const options: ChartOptions<'bar'> = {
    indexAxis: horizontal ? 'y' : 'x',
    plugins: {
      legend: { display: series.length > 1, position: 'top', align: 'end' },
      tooltip: {
        callbacks: {
          label: (ctx) => {
            const v = horizontal ? ctx.parsed.x : ctx.parsed.y;
            return `${ctx.dataset.label}: ${v == null ? '데이터 없음' : v.toLocaleString('ko-KR')}${ySuffix ?? ''}`;
          },
        },
      },
    },
    scales: horizontal ? { x: { ...scales.y, grid: { color: INK.grid } }, y: { ...scales.x } } : scales,
  };
  return (
    <div style={{ height }} role="img" aria-label={ariaLabel}>
      <Bar
        options={options}
        data={{
          labels,
          datasets: series.map((s) => ({
            label: s.label,
            data: s.data,
            backgroundColor: colorsPerBar && series.length === 1 ? colorsPerBar : s.color,
            borderRadius: 4,
            borderSkipped: 'start',
            maxBarThickness: 28,
            borderColor: INK.surface,
            borderWidth: 1,
          })),
        }}
      />
    </div>
  );
}
