import {
  BarElement,
  CategoryScale,
  Chart as ChartJS,
  Filler,
  Legend,
  LineElement,
  LinearScale,
  PointElement,
  Tooltip,
} from 'chart.js';
import { INK } from './palette';

ChartJS.register(CategoryScale, LinearScale, BarElement, LineElement, PointElement, Tooltip, Legend, Filler);

ChartJS.defaults.font.family =
  "'Pretendard', 'Apple SD Gothic Neo', 'Malgun Gothic', system-ui, -apple-system, sans-serif";
ChartJS.defaults.font.size = 12;
ChartJS.defaults.color = INK.secondary;
ChartJS.defaults.animation = false; // 불필요한 애니메이션 최소화
ChartJS.defaults.maintainAspectRatio = false;
ChartJS.defaults.plugins.tooltip.backgroundColor = '#191919';
ChartJS.defaults.plugins.tooltip.padding = 8;
ChartJS.defaults.plugins.legend.labels.boxWidth = 10;
ChartJS.defaults.plugins.legend.labels.boxHeight = 10;

export { ChartJS };
