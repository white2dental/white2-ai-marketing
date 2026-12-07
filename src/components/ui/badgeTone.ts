export type BadgeTone = 'neutral' | 'info' | 'good' | 'warning' | 'serious' | 'critical' | 'offline';

export function runStatusTone(status: string): BadgeTone {
  if (status === 'succeeded') return 'good';
  if (status === 'failed' || status === 'timeout') return 'critical';
  if (status === 'running') return 'info';
  return 'neutral';
}

export function severityTone(sev: string): BadgeTone {
  switch (sev) {
    case 'critical':
      return 'critical';
    case 'high':
      return 'serious';
    case 'medium':
      return 'warning';
    case 'low':
      return 'info';
    default:
      return 'neutral';
  }
}

export function integrationTone(status: string): BadgeTone {
  switch (status) {
    case 'connected':
      return 'good';
    case 'testing':
      return 'info';
    case 'error':
      return 'critical';
    default:
      return 'offline';
  }
}

export function agentTone(status: string, enabled: boolean): BadgeTone {
  if (!enabled) return 'offline';
  switch (status) {
    case 'busy':
      return 'info';
    case 'idle':
      return 'good';
    case 'error':
      return 'critical';
    case 'paused':
      return 'warning';
    default:
      return 'offline';
  }
}
