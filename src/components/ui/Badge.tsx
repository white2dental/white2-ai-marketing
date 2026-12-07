import type { ReactNode } from 'react';
import type { BadgeTone } from './badgeTone';

const ICON: Record<BadgeTone, string> = {
  neutral: '•',
  info: 'i',
  good: '✓',
  warning: '!',
  serious: '!',
  critical: '✕',
  offline: '○',
};

/** 상태 색상은 항상 아이콘+텍스트와 함께 사용 (색상만으로 의미 전달 금지) */
export function Badge({ tone = 'neutral', children }: { tone?: BadgeTone; children: ReactNode }) {
  return (
    <span className={`badge badge-${tone}`}>
      <span className="badge-icon" aria-hidden="true">
        {ICON[tone]}
      </span>
      {children}
    </span>
  );
}

export function NotConnectedBadge({ text = '미연동' }: { text?: string }) {
  return <Badge tone="offline">{text}</Badge>;
}
