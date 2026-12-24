import { useState } from 'react';
import { hasMinRole, useAuth } from '../../auth/AuthContext';
import { Badge, NotConnectedBadge } from '../../components/ui/Badge';
import { Panel } from '../../components/ui/Panel';
import { fmtDateTime } from '../../lib/format';
import { ROLE_RANK } from '../../lib/labels';
import { confirmTikTokAccount, fetchTikTokStatus, startTikTokAuth, type TikTokStatus } from '../../services/tiktokService';
import { tiktokResult } from './tiktokResult';

/** TikTok Sandbox 계정 확인. 콜백 결과 문구는 안내일 뿐이고, 연결 여부는 항상 서버 상태로 표시한다. */
export function TikTokPanel() {
  const { profile } = useAuth();
  const [result] = useState(() => tiktokResult(window.location.search));
  const [status, setStatus] = useState<TikTokStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(0);
  if (!hasMinRole(profile, ROLE_RANK.admin)) return null;

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  const check = () => run(async () => {
    setStatus(null);
    setStatus(await fetchTikTokStatus());
    setNow(Date.now());
  });
  const start = () => run(async () => window.location.assign(await startTikTokAuth()));

  const confirm = (openId: string) => run(async () => {
    await confirmTikTokAccount(openId);
    setStatus(await fetchTikTokStatus());
    setNow(Date.now());
  });

  const c = status?.connection;
  const who = status?.identity;
  const isOwner = hasMinRole(profile, ROLE_RANK.owner);
  const expired = !!c && Date.parse(c.access_expires_at) <= now;
  return (
    <Panel
      title="TikTok 연결 (Sandbox)"
      subtitle="승인된 시험 계정의 로그인·계정 확인만 합니다. 영상 업로드·게시는 미연동입니다."
      actions={
        <>
          <button className="btn btn-sm" disabled={busy} onClick={() => void check()}>{busy ? '확인 중…' : '상태 확인'}</button>
          {status?.configured && (who?.confirmed || isOwner) && (
            <button className={who && !who.confirmed ? 'btn btn-sm' : 'btn btn-sm btn-primary'} disabled={busy} onClick={() => void start()}>
              {c ? '다시 인증' : who?.confirmed ? 'TikTok 인증 시작' : who ? '다른 계정으로 다시 확인' : '계정 확인 로그인'}
            </button>
          )}
        </>
      }
    >
      {result && <div className="alert alert-warning" role="status">{result}</div>}
      {error && <div className="alert alert-error" role="alert">{error}</div>}
      {!status && !error && <p className="muted small">상태 확인을 누르면 서버에 저장된 연결 상태를 조회합니다.</p>}
      {status && !c && (
        <p>
          <NotConnectedBadge /> {!status.configured ? '서버 설정(TikTok 앱 자격증명·암호화 키)이 없습니다.'
            : who?.confirmed ? `연결할 계정: ${who.display_name} (확정됨). 인증을 시작하면 연결됩니다.`
              : '먼저 연결할 계정을 확인합니다. 이름과 고유번호만 읽고, 게시 권한은 요청하지 않으며, 로그인 정보는 저장하지 않습니다.'}
        </p>
      )}
      {status?.configured && who && !who.confirmed && who.open_id && (
        <div className="alert alert-warning">
          <div>방금 로그인한 계정: <strong>{who.display_name}</strong> · 고유번호 <code>{who.open_id}</code> · {fmtDateTime(who.seen_at)}</div>
          {isOwner ? <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => void confirm(who.open_id!)}>이 계정이 맞습니다 (확정)</button>
            : <div className="small">최고 관리자(owner)의 확정을 기다립니다.</div>}
        </div>
      )}
      {c && (
        <p>
          {!c.approved ? <Badge tone="warning">현재 승인된 계정이 아님 — 다시 인증 필요</Badge>
            : expired ? <Badge tone="warning">접근 토큰 만료 — 다시 인증 필요</Badge> : <Badge tone="good">계정 확인됨</Badge>}{' '}
          {c.display_name} · 인증 {fmtDateTime(c.connected_at)} · 접근 토큰 만료 {fmtDateTime(c.access_expires_at)} (자동 갱신 미구현)
        </p>
      )}
      {status?.rejected && (
        <p className="small">
          최근 거부된 계정(저장 안 함): {status.rejected.display_name} · open_id <code>{status.rejected.open_id}</code> · {fmtDateTime(status.rejected.at)}.
          승인된 계정과 달라 거부된 기록이며, 이 값을 승인 계정으로 등록하라는 안내가 아닙니다.
        </p>
      )}
      {status && <p className="muted small">TikTok 에 등록할 Redirect URI: <code>{status.redirect_uri}</code></p>}
    </Panel>
  );
}
