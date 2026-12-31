import { useCallback, useEffect, useState } from 'react';
import { hasMinRole, useAuth } from '../../auth/AuthContext';
import { Badge } from '../../components/ui/Badge';
import type { BadgeTone } from '../../components/ui/badgeTone';
import { Panel } from '../../components/ui/Panel';
import { fmtDateTime } from '../../lib/format';
import { ROLE_RANK } from '../../lib/labels';
import { startYouTubeAuth } from '../../services/youtubeService';
import { fetchUploadState, forgetUploadGrant, recheckUpload, requestPrivateUpload, type UploadOutcome, type UploadRecord, type UploadState } from '../../services/youtubeUploadService';

const STATUS: Record<UploadRecord['status'], [BadgeTone, string]> = {
  starting: ['info', '시작 중'], sending: ['info', '전송 중'], not_sent: ['neutral', '업로드 안 됨'],
  uncertain: ['warning', '결과 불확실'], uploaded_private: ['good', '비공개 업로드 확인'],
};
const NOT_PRIVATE = '비공개가 아닌 상태로 응답했습니다. 지금 YouTube Studio 에서 영상을 비공개로 바꾸십시오.';

function outcomeText(o: UploadOutcome): string {
  const shape = o.session_shape ? ` 전송 주소 형식: ${o.session_shape.host} / ${o.session_shape.params.join(', ')}` : '';
  const text = o.status === 'uploaded_private' ? '공식 채널에 비공개로 올라간 것을 확인했습니다. YouTube 의 영상 처리는 더 걸릴 수 있습니다.'
    : o.status === 'not_sent' ? `영상이 올라가지 않았습니다 (${o.code}).${shape}`
      : `${o.code === 'NOT_PRIVATE' ? NOT_PRIVATE : '결과가 불확실합니다. 다시 올리지 말고 아래 기록에서 재조회하십시오.'} (${o.code})`;
  return o.recorded ? text : `${text} 결과 기록에 실패했으므로 3분 뒤 재조회하십시오.`;
}

/** refresh 가 바뀌면 상태를 다시 읽는다(동의를 마친 직후) */
export function YouTubeUploadPanel({ refresh }: { refresh: number }) {
  const { profile } = useAuth();
  return hasMinRole(profile, ROLE_RANK.admin) ? <UploadPanel refresh={refresh} /> : null;
}

/** 합성 시험 영상 1개의 비공개 업로드. 누를 때만 실행하고 실패해도 자동으로 다시 시도하지 않는다. */
function UploadPanel({ refresh }: { refresh: number }) {
  const [state, setState] = useState<UploadState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<UploadOutcome | null>(null);
  const [agreed, setAgreed] = useState(false);
  const [busy, setBusy] = useState(false);
  const { refreshProfile } = useAuth();
  // 서버에서 끝난 로그인 때문에 거부됐다면 다시 로그인하게 한다(살아 있으면 화면은 그대로다)
  const fail = useCallback((e: unknown) => {
    setError(e instanceof Error ? e.message : String(e));
    void refreshProfile();
  }, [refreshProfile]);

  const load = useCallback(() => fetchUploadState().then(setState, (e: unknown) => {
    setState(null);
    fail(e);
  }), [fail]);
  useEffect(() => { void load(); }, [load, refresh]);

  async function run(action: () => Promise<UploadOutcome>) {
    setBusy(true);
    setError(null);
    setResult(null);
    setAgreed(false);
    try {
      setResult(await action());
    } catch (e) {
      fail(e);
    }
    await load();
    setBusy(false);
  }

  async function forget() {
    setBusy(true);
    setError(null);
    await forgetUploadGrant().catch(fail);
    await load();
    setBusy(false);
  }

  async function consent() {
    setBusy(true);
    setError(null);
    try {
      window.location.assign(await startYouTubeAuth('upload'));
    } catch (e) {
      fail(e);
      setBusy(false);
    }
  }

  const ready = !!state?.configured && state.enabled && state.asset.valid;
  const taken = !!state?.uploads.some((u) => u.status !== 'not_sent');
  return (
    <Panel
      title="YouTube 비공개 시험 업로드"
      subtitle="서버에 고정된 합성 시험 영상 1개만 공식 채널(@white_e)에 비공개로 올립니다. 공개·예약 게시와 구독자 알림은 없습니다."
      actions={<button className="btn btn-sm" disabled={busy} onClick={() => { setError(null); void load(); }}>상태 새로고침</button>}
    >
      {error && <div className="alert alert-error" role="alert">{error}</div>}
      {result && <div className={`alert ${result.status === 'uploaded_private' && result.recorded ? 'alert-info' : 'alert-warning'}`} role="status">{outcomeText(result)}</div>}
      {state && (
        <>
          <p>
            {!state.configured ? <Badge>미연동: 서버 설정 없음</Badge> : state.enabled ? <Badge tone="warning">업로드 잠금 해제됨</Badge> : <Badge>업로드 잠김</Badge>}{' '}
            {state.grant ? <Badge tone="good">업로드 권한 있음</Badge> : <Badge>업로드 권한 없음</Badge>}{' '}
            <span className="muted small">시험 영상: {state.asset.label}, {state.asset.bytes.toLocaleString('ko-KR')}바이트{state.asset.valid ? '' : ' — 검증 실패'}</span>
          </p>
          <p>
            <b>1. 업로드 권한 동의</b>{' '}
            <button className="btn btn-sm" disabled={busy || !ready} onClick={() => void consent()}>Google 에서 동의</button>{' '}
            {state.grant_stored && <><button className="btn btn-sm btn-danger" disabled={busy} onClick={() => void forget()}>저장된 권한 삭제</button>{' '}</>}
            <span className="muted small">
              {state.grant ? `${fmtDateTime(state.grant.expires_at)} 까지 유효합니다.` : '채널 읽기와 영상 업로드 권한을 요청합니다. 계정 선택 화면에서 개인 채널이 아니라 @white_e 채널을 고르십시오. 다른 채널이면 거부되고 권한은 저장되지 않습니다. 권한은 암호화해 저장하고 최대 1시간만 쓸 수 있습니다. 시험이 끝나면 삭제하십시오.'}
            </span>
          </p>
          <p>
            <b>2. 비공개 업로드</b>{' '}
            <label className="small" style={{ display: 'inline' }}><input type="checkbox" style={{ width: 'auto' }} checked={agreed} disabled={busy || !ready || !state.grant || taken} onChange={(e) => setAgreed(e.target.checked)} /> 공식 채널에 비공개 시험 영상 1개를 올립니다</label>{' '}
            <button className="btn btn-sm btn-primary" disabled={busy || !ready || !state.grant || taken || !agreed} onClick={() => void run(() => requestPrivateUpload(state.asset.sha256))}>{busy ? '처리 중…' : '비공개로 업로드'}</button>{' '}
            {taken && <span className="muted small">이 시험 영상의 기록이 있어 다시 올릴 수 없습니다.</span>}
          </p>
          {state.uploads.length > 0 && (
            <div className="table-scroll">
              <table className="data-table">
                <thead><tr><th>요청</th><th>상태</th><th>코드</th><th>영상</th><th></th></tr></thead>
                <tbody>
                  {state.uploads.map((u) => (
                    <tr key={u.id}>
                      <td>{fmtDateTime(u.created_at)}</td>
                      <td><Badge tone={STATUS[u.status][0]}>{STATUS[u.status][1]}</Badge></td>
                      <td>{u.code}{u.code === 'NOT_PRIVATE' && <div className="small">{NOT_PRIVATE}</div>}</td>
                      <td>{u.video_id ? <a href={`https://studio.youtube.com/video/${u.video_id}/edit`} target="_blank" rel="noreferrer">Studio 에서 보기</a> : '—'}</td>
                      <td>{u.can_recheck && <button className="btn btn-sm" disabled={busy || !state.grant} title={state.grant ? undefined : '업로드 권한 동의가 먼저 필요합니다'} onClick={() => void run(() => recheckUpload(u.id))}>재조회</button>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </Panel>
  );
}
