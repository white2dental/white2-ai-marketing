import { Badge, NotConnectedBadge } from '../../components/ui/Badge';

/** 실행 방식 안내: 작업 등록 ≠ AI 실행. 현재는 수동 실행만 동작 */
export function ExecutionModeNotice() {
  return (
    <div className="alert alert-info exec-mode" role="note">
      <div>
        <b>실행 방식: 수동</b> <Badge tone="good">동작</Badge> 관리자가 ChatGPT 또는 Claude 세션을 열어 “공동 작업실 확인”을 지시하면, 해당 AI 가
        Supabase 연동으로 작업을 읽고 <code>agent_claim_task</code> 로 실행을 시작합니다.
      </div>
      <div>
        <b>자동 실행</b> <NotConnectedBadge /> 작업이 등록돼도 AI 가 스스로 깨어나지 않습니다. 실행 기록이 없는 작업은 “실행 기록 없음”으로
        표시됩니다. (향후 옵션: docs/COLLABORATION.md)
      </div>
    </div>
  );
}
