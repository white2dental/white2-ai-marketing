import { useCallback, useState } from 'react';
import { Panel } from '../../components/ui/Panel';
import { fmtDateTime } from '../../lib/format';
import { activateDevIntent, getDevIntentStatus, revokeDevIntent } from '../../services/automationService';
import { toDataError } from '../../services/errors';
import { useAsyncData } from './useAsyncData';

/** 2단계(수신 API·GitHub 실시간 재확인) 연결 여부 */
const API_CONNECTED: boolean = true;

/** GPT 개발 승인 의사 위임(기본 꺼짐). 기록만 남기며 승인 상태·병합·배포는 바꾸지 않는다 */
export function DevIntentPanel({ isOwner }: { isOwner: boolean }) {
  const st = useAsyncData(useCallback(() => getDevIntentStatus(), []));
  const [token, setToken] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const act = async (fn: (reason: string) => Promise<unknown>) => {
    const reason = window.prompt('사유를 입력하십시오.')?.trim();
    if (!reason) return;
    try { await fn(reason); setMsg(null); st.reload(); } catch (e) { setMsg(toDataError(e).message); }
  };
  const activate = () => {
    const days = Number(window.prompt('위임 기간(1~7일). 기존 위임은 교체됩니다.', '7'));
    if (days) void act(async (r) => setToken((await activateDevIntent(days, r)).token));
  };
  const d = st.data;
  return (
    <Panel title="GPT 개발 승인 의사 위임" subtitle="실제 검수 90점 이상·CI·같은 PR/커밋이 확인된 건에 승인 의사만 기록합니다. 최종 승인·병합·배포는 관리자가 합니다."
      actions={d && <div className="row-gap">
        {isOwner && <button className="btn" disabled={!API_CONNECTED} onClick={activate}>기간 한정 켜기</button>}
        {d.expires_at && <button className="btn btn-danger" onClick={() => void act(async (r) => { await revokeDevIntent(r); setToken(null); })}>철회</button>}
      </div>}>
      {st.error && <p>{st.error.kind === 'schema_missing' ? '미연동 — 마이그레이션 미적용' : st.error.message}</p>}
      {d && <p>상태: {d.expires_at ? `켜짐 · ${fmtDateTime(d.expires_at)} 만료` : '꺼짐'}{!API_CONNECTED && ' · 수신 API 미연동(다음 단계)'}</p>}
      {token && <p role="alert">GPT 연결 비밀에만 저장하십시오(1회 표시): <code>{token}</code> <button className="btn btn-sm" onClick={() => setToken(null)}>닫기</button></p>}
      {d?.records.map((r) => <p key={r.entity_id} className="small">PR #{r.details.proof.pr} · {r.details.proof.head_sha.slice(0, 10)} · {r.details.score}점 · {fmtDateTime(r.occurred_at)}</p>)}
      {msg && <p role="alert">{msg}</p>}
    </Panel>
  );
}
