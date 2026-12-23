import { useCallback, useState } from 'react';
import { Badge, NotConnectedBadge } from '../../components/ui/Badge';
import { fmtDateTime, fmtNumber } from '../../lib/format';
import { activateDevApproval, getDevApprovalStatus, revokeDevApproval } from '../../services/automationService';
import { toDataError } from '../../services/errors';
import { useAsyncData } from './useAsyncData';

const DAYS = 7;
const MAX_APPROVALS = 20;

/** GPT 내부 개발 승인 위임: 켜기(owner)·철회(admin). 운영 승인(병합·배포·DB 적용)과 별개 */
export function DevApprovalSection({ isOwner }: { isOwner: boolean }) {
  const st = useAsyncData(useCallback(() => getDevApprovalStatus(), []));
  const [msg, setMsg] = useState<string | null>(null);
  const grant = st.data?.grant ?? null;

  const run = async (question: string, action: (reason: string) => Promise<unknown>, done: string) => {
    const reason = window.prompt(question);
    if (!reason?.trim()) return;
    try {
      await action(reason.trim());
      setMsg(done);
      st.reload();
    } catch (e) {
      setMsg(toDataError(e).message);
    }
  };

  return (
    <div>
      <h3 className="small">GPT 내부 개발 승인 위임</h3>
      {st.error ? (
        <p className="small"><NotConnectedBadge text="미연동" /> {st.error.kind === 'schema_missing'
          ? '마이그레이션(20261223000100_dev_internal_approval.sql)이 적용되지 않았습니다.' : st.error.message}</p>
      ) : !st.data ? (
        <p className="small muted">불러오는 중…</p>
      ) : (
        <>
          <div className="row-gap">
            {grant ? <Badge tone="good">켜짐</Badge> : <Badge tone="neutral">꺼짐(기본)</Badge>}
            {grant && <span className="small">{grant.agent} · 만료 {fmtDateTime(grant.expires_at)} · 사용 {fmtNumber(grant.used)}/{fmtNumber(grant.max_approvals)}건</span>}
            {isOwner && !grant && (
              <button className="btn btn-sm" onClick={() => run(
                `GPT 가 실제 검수·CI 를 통과한 개발 작업을 작업실에서 직접 완료 처리하도록 ${DAYS}일·최대 ${MAX_APPROVALS}건 위임합니다. 병합·배포·운영 DB 적용 승인은 포함되지 않습니다. 사유를 입력하십시오.`,
                (r) => activateDevApproval(DAYS, MAX_APPROVALS, r), '위임을 켰습니다.')}>{DAYS}일 위임 켜기</button>
            )}
            {grant && <button className="btn btn-sm btn-danger" onClick={() => run('철회 사유를 입력하십시오.', revokeDevApproval, '위임을 철회했습니다.')}>철회</button>}
          </div>
          {st.data.recent.length > 0 && (
            <ul className="small">
              {st.data.recent.map((x) => <li key={x.task_id + x.decided_at}>{fmtDateTime(x.decided_at)} · {x.title} · {x.agent} 내부 승인(운영 승인 아님)</li>)}
            </ul>
          )}
        </>
      )}
      {msg && <div className="alert alert-info">{msg}</div>}
    </div>
  );
}
