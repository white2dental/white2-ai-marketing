/**
 * 모듈 레지스트리 — 사이드바, 라우팅, 개발 현황 표시의 단일 기준.
 * 새 모듈을 개발하면 status 를 'active' 로 바꾸고 element 를 App.tsx 라우트에 연결합니다.
 */
export type ModuleStatus = 'active' | 'partial' | 'planned';
export type ModuleGroup = 'operations' | 'production' | 'insight' | 'admin';

export interface ModuleDef {
  id: string;
  no: number;
  path: string;
  name: string;
  nameKo: string;
  group: ModuleGroup;
  status: ModuleStatus;
  phase: number;
  summary: string;
  plannedFeatures: string[];
  /** 이미 준비된 DB 테이블 */
  tables: string[];
}

export const GROUP_LABELS: Record<ModuleGroup, string> = {
  operations: '운영',
  production: '제작',
  insight: '분석·모니터링',
  admin: '관리',
};

export const MODULES: ModuleDef[] = [
  {
    id: 'overview', no: 1, path: '/performance', name: 'Overview Dashboard', nameKo: '성과', group: 'operations',
    status: 'active', phase: 1,
    summary: '콘텐츠 생산, 비용, 품질, 에이전트, 시장 모니터링, 알림을 한 화면에서 확인합니다.',
    plannedFeatures: ['목표 대비 실적', '예산 소진율 경고'],
    tables: ['contents', 'api_usage', 'quality_reviews', 'ai_agents', 'task_runs', 'market_findings', 'notifications'],
  },
  {
    id: 'collaboration', no: 2, path: '/collaboration', name: 'AI Collaboration Engine', nameKo: 'GPT·Claude 공동 작업실', group: 'operations',
    status: 'active', phase: 2,
    summary: '공동 작업 큐로 GPT와 Claude가 지시·결과·질문·검수를 주고받고 관리자가 승인합니다. 텍스트 작업은 서버 워커(관리자 1회 실행·정기 실행)로 자동 처리되며, 개발·제작 작업은 세션 실행입니다.',
    plannedFeatures: ['AI 단톡방 결론을 제작 작업으로 넘기기', '개발·이미지 작업 전용 실행기(현재 수동 세션)', '작업 유형별 실행 정책 화면'],
    tables: ['work_tasks', 'task_messages', 'task_runs', 'ai_agents', 'quality_reviews', 'approvals', 'api_usage', 'budget_reservations', 'schedule_runs', 'ai_rooms', 'ai_room_messages', 'ai_room_works'],
  },
  {
    id: 'content-studio', no: 3, path: '/content-studio', name: 'Content Studio', nameKo: '이미지·카드뉴스 제작', group: 'production',
    status: 'partial', phase: 3,
    summary: '광고 이미지·카드뉴스를 의뢰→기획→카피·콘셉트→제작→검수→수정→승인 단계로 만듭니다. 한글 문구는 편집 가능한 텍스트로 합성하고, 교차 검수 합격·관리자 승인 버전만 잠금·납품합니다.',
    plannedFeatures: ['AI 이미지 생성 실제 연동 — 미연동(이미지 비용 가드 구현 후)', 'PDF 납품', '브랜드 글꼴 내장', '외부 발행(Phase 5)'],
    tables: ['contents', 'content_versions', 'content_assets', 'studio_briefs', 'studio_stage_events', 'quality_reviews', 'approvals'],
  },
  {
    id: 'character-studio', no: 4, path: '/character-studio', name: 'Character Studio', nameKo: '공식 3D 캐릭터 라이브러리', group: 'production',
    status: 'planned', phase: 4,
    summary: '화이트이치과 공식 3D 캐릭터의 포즈·표정·의상 자산을 일관되게 관리합니다.',
    plannedFeatures: ['캐릭터 시트', '포즈/표정 라이브러리', '사용 이력'],
    tables: ['contents', 'content_assets'],
  },
  {
    id: 'video-studio', no: 5, path: '/video-studio', name: 'Video Studio', nameKo: '영상·음성·자막·편집', group: 'production',
    status: 'planned', phase: 4,
    summary: '숏폼/롱폼 영상, 음성, 자막, 편집 작업을 관리합니다.',
    plannedFeatures: ['스크립트→스토리보드', '음성 합성 연동', '자막 생성', '편집 버전 관리'],
    tables: ['contents', 'content_versions', 'content_assets'],
  },
  {
    id: 'library', no: 6, path: '/library', name: 'Content Library', nameKo: '콘텐츠·결과물 관리', group: 'production',
    status: 'planned', phase: 2,
    summary: '모든 콘텐츠와 버전, 제작 결과물을 검색·관리합니다.',
    plannedFeatures: ['검색/필터', '버전 비교', '결과물 미리보기', '전문칼럼 데이터 읽기 전용 연동'],
    tables: ['contents', 'content_versions', 'content_assets', 'integration_connections'],
  },
  {
    id: 'quality', no: 7, path: '/quality', name: 'Quality Control', nameKo: '품질 검수·관리자 평가', group: 'production',
    status: 'planned', phase: 2,
    summary: '항목별 품질 점수, 의료광고 준수 여부, 관리자 승인과 평가를 관리합니다.',
    plannedFeatures: ['검수 체크리스트', '관리자 승인 대기함', '평가(1~5점) 및 피드백 루프'],
    tables: ['quality_reviews', 'approvals'],
  },
  {
    id: 'market-radar', no: 8, path: '/market-radar', name: 'Market Radar', nameKo: '경쟁업체·마케팅 사례 분석', group: 'insight',
    status: 'planned', phase: 3,
    summary: '국내외 경쟁 치과, 광고대행사, 타 업종 사례를 출처와 함께 기록하고 적용 가능성·비용을 분석합니다.',
    plannedFeatures: ['모니터링 출처 관리', '발견 사항 등록/분석', '적용 가능성·예상 비용 평가', '중요 발견 알림'],
    tables: ['market_sources', 'market_findings'],
  },
  {
    id: 'platform-hub', no: 9, path: '/platform-hub', name: 'AI Platform Hub', nameKo: '외부 AI 플랫폼·신기술', group: 'insight',
    status: 'planned', phase: 3,
    summary: 'AI 플랫폼과 모델, 단가, 연동 상태, 신기술 평가를 관리합니다.',
    plannedFeatures: ['플랫폼/모델 등록', '단가 관리', '연동 테스트', '신기술 평가 기록'],
    tables: ['ai_platforms', 'ai_models'],
  },
  {
    id: 'publishing', no: 10, path: '/publishing', name: 'Publishing Center', nameKo: 'SNS 발행 관리', group: 'operations',
    status: 'partial', phase: 5,
    summary: '완성된 이미지와 영상을 담아 매체별 조건을 확인하고 확정합니다. 확정한 이미지는 인스타그램·페이스북·스레드에 올릴 수 있습니다. 영상, 유튜브·틱톡, 일정 관리는 미연동입니다.',
    plannedFeatures: ['영상·유튜브·틱톡 게시 — 미연동', '발행 캘린더', '채널별 발행 상태', '발행 전 최종 승인'],
    tables: ['publish_posts', 'publish_media', 'publish_deliveries', 'media_reviews'],
  },
  {
    id: 'advertising', no: 11, path: '/advertising', name: 'Advertising Center', nameKo: '광고 소재·성과', group: 'insight',
    status: 'planned', phase: 5,
    summary: '광고 소재와 캠페인 성과를 관리합니다.',
    plannedFeatures: ['소재 버전 관리', '캠페인 성과 수집', '소재별 성과 비교'],
    tables: [],
  },
  {
    id: 'intelligence', no: 12, path: '/intelligence', name: 'Intelligence Center', nameKo: 'SEO·GEO·광고·CRM 분석', group: 'insight',
    status: 'planned', phase: 6,
    summary: '검색·생성형 검색 노출, 광고, CRM 지표를 통합 분석합니다. (환자 개인정보는 별도 보안 검토 후)',
    plannedFeatures: ['SEO/GEO 노출 추적', '광고 성과 분석', 'CRM 집계 지표(비식별)'],
    tables: [],
  },
  {
    id: 'notifications', no: 13, path: '/notifications', name: 'Notification Center', nameKo: '통합 알림', group: 'admin',
    status: 'planned', phase: 2,
    summary: '품질, 비용, 시장, 작업 오류 알림을 중요도별로 확인합니다.',
    plannedFeatures: ['알림 목록/읽음 처리', '중요도 필터', '외부 채널 발송'],
    tables: ['notifications'],
  },
  {
    id: 'cost', no: 14, path: '/cost', name: 'Cost Management', nameKo: 'API 비용·예산', group: 'admin',
    status: 'planned', phase: 2,
    summary: '플랫폼별 API 사용량과 비용, 예산 소진율을 관리합니다.',
    plannedFeatures: ['일/월별 비용', '예산 대비 소진율', '초과 시 자동 중단(서버)'],
    tables: ['api_usage', 'system_settings'],
  },
  {
    id: 'settings', no: 15, path: '/settings', name: 'System Settings', nameKo: '운영 설정·권한', group: 'admin',
    status: 'partial', phase: 1,
    summary: '운영 설정 조회/변경, 변경 이력, 이전 설정 복원. 관리자 계정 관리는 Phase 2.',
    plannedFeatures: ['관리자 계정 승인/역할 변경 화면', '설정 항목별 전용 입력 폼'],
    tables: ['system_settings', 'setting_history', 'admin_users', 'roles', 'audit_logs'],
  },
];

export const STATUS_LABELS: Record<ModuleStatus, string> = {
  active: '운영',
  partial: '일부 구현',
  planned: '개발 예정',
};
