import { useEffect, useRef, useState } from 'react';
import { hasMinRole, useAuth } from '../../auth/AuthContext';
import { Badge, NotConnectedBadge } from '../../components/ui/Badge';
import { Panel } from '../../components/ui/Panel';
import { ROLE_RANK } from '../../lib/labels';
import { finishYouTubeAuth, startYouTubeAuth } from '../../services/youtubeService';
import { CONFIRM, UPLOAD_SAVED, VERIFIED, youtubeMessage, youtubeReturnCode } from './youtubeResult';

export function YouTubePanel({ onFinished }: { onFinished?: () => void }) {
  const { profile } = useAuth();
  return hasMinRole(profile, ROLE_RANK.admin) ? <YouTubeAuth onFinished={onFinished} /> : null;
}

/** 공식 채널 확인(읽기 전용, 저장 없음). Google 동의 뒤의 마무리는 업로드 권한 동의도 여기서 한다(돌아오는 주소가 같다). */
function YouTubeAuth({ onFinished }: { onFinished?: () => void }) {
  const { refreshProfile } = useAuth();
  const [code, setCode] = useState(() => youtubeReturnCode(window.location.search));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(code === CONFIRM);
  const handled = useRef(false);

  useEffect(() => {
    if (!code || handled.current) return;
    handled.current = true; // 마무리 요청은 한 번만(서버도 1회만 허용)
    // 새로고침으로 다시 요청하지 않게 결과 값을 주소에서 지운다
    const url = new URL(window.location.href);
    url.searchParams.delete('youtube_oauth');
    window.history.replaceState(window.history.state, '', url);
    if (code !== CONFIRM) return;
    finishYouTubeAuth()
      .then((result) => {
        setCode(result);
        if (result === 'ADMIN_SESSION_INVALID') void refreshProfile(); // 서버에서 끝난 로그인이면 다시 로그인하게 한다
      }, (e: unknown) => {
        setCode(null);
        setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        setBusy(false);
        onFinished?.();
      });
  }, [code, onFinished, refreshProfile]);

  async function start() {
    setBusy(true);
    setError(null);
    setCode(null);
    try {
      window.location.assign(await startYouTubeAuth());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
      void refreshProfile();
    }
  }

  const message = code && (youtubeMessage(code) ?? 'YouTube 채널 확인에 실패했습니다. 다시 시작하십시오.');
  return (
    <Panel
      title="YouTube 공식 채널 확인"
      subtitle="공식 채널(@white_e)의 계정인지 읽기 권한으로 확인만 합니다. 영상 업로드 권한은 아래에서 따로 받습니다."
      actions={<button className="btn btn-sm btn-primary" disabled={busy} onClick={() => void start()}>{busy ? '확인 중…' : '채널 확인 시작'}</button>}
    >
      {message && <div className={`alert ${code === VERIFIED || code === UPLOAD_SAVED ? 'alert-info' : 'alert-warning'}`} role="status">{message}</div>}
      {error && <div className="alert alert-error" role="alert">{error}</div>}
      <p>
        <NotConnectedBadge /> {code === VERIFIED && <Badge tone="good">이번 확인: 공식 채널</Badge>} 확인 결과는 저장하지 않으며 화면을 벗어나면 사라집니다.
      </p>
    </Panel>
  );
}
