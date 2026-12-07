import { Link } from 'react-router-dom';
import { Badge, NotConnectedBadge } from '../../components/ui/Badge';

/** 실행 방식 안내: 작업 등록 ≠ AI 실행. 실행 기록의 채널로 수동/모의/실제를 구분 */
export function ExecutionModeNotice() {
  return (
    <div className="alert alert-info exec-mode" role="note">
      <div>
        <b>수동 실행</b> <Badge tone="good">동작</Badge> 관리자가 ChatGPT 또는 Claude 세션에 “공동 작업실 확인”을 지시하면, 해당 AI 가 Supabase 연동으로
        작업을 읽고 <code>agent_claim_task</code> 로 실행을 시작합니다.
      </div>
      <div>
        <b>모의 실행 (서버 워커)</b> <Badge tone="info">관리자 1회 실행</Badge> 테스트 작업만 처리하며 실제 AI 호출·비용이 없습니다. 실행 기록에 “워커 — 모의”로 표시됩니다.
      </div>
      <div>
        <b>자동 실행 (정기 · 실제 호출)</b> <NotConnectedBadge text="미활성" /> 예산 한도·모델·API 키·자동 실행 스위치가 모두 설정되고 관리자가 정기 실행을 승인하기
        전까지 AI 가 스스로 깨어나지 않습니다. <Link to="/collaboration/automation">자동 실행 관리</Link>
      </div>
    </div>
  );
}
