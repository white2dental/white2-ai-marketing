/** public.get_dashboard_overview() 반환 구조 */
export interface DashboardOverview {
  period: { from: string; to: string; bucket: 'day' | 'week' | 'month'; timezone: string };
  content_totals: {
    total: number;
    draft: number;
    in_production: number;
    in_review: number;
    completed: number;
    on_hold: number;
    failed: number;
    archived: number;
  };
  content_trend: { bucket: string; created: number; completed: number }[];
  content_by_type: { content_type: string; count: number }[];
  usage_by_platform: {
    platform_code: string;
    platform_name: string;
    integration_status: string;
    requests: number;
    cost_krw: number;
    cost_usd: number;
  }[];
  cost_total_krw: number;
  quality_trend: { bucket: string; avg_score: number | null; reviews: number }[];
  quality_by_platform: { platform_name: string; reviews: number; passed: number; pass_rate: number | null }[];
  quality_summary: { reviews: number; avg_score: number | null; pass_rate: number | null };
  pending_approvals: number;
  task_status: {
    queued: number;
    in_progress: number;
    awaiting_approval: number;
    on_hold: number;
    failed_in_period: number;
    done_in_period: number;
  };
  agents: {
    code: string;
    name: string;
    platform_name: string | null;
    status: string;
    is_enabled: boolean;
    active_tasks: number;
    last_heartbeat_at: string | null;
  }[];
  recent_runs: {
    id: string;
    status: string;
    started_at: string;
    finished_at: string | null;
    duration_ms: number | null;
    error_code: string | null;
    error_message: string | null;
    task_title: string | null;
    agent_name: string | null;
  }[];
  run_summary: { total: number; succeeded: number; failed: number };
  market: {
    new_in_period: number;
    unreviewed: number;
    sources_active: number;
    recent: {
      id: string;
      title: string;
      category: string;
      importance: string;
      status: string;
      applicability_score: number | null;
      estimated_cost_krw: number | null;
      discovered_at: string;
      source_name: string | null;
    }[];
  };
  notifications: {
    unread: number;
    recent: {
      id: string;
      severity: string;
      category: string;
      title: string;
      link_path: string | null;
      read_at: string | null;
      created_at: string;
    }[];
  };
}
