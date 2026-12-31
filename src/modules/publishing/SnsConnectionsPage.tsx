import { useCallback, useState } from 'react';
import { Link } from 'react-router-dom';
import { hasMinRole, useAuth } from '../../auth/AuthContext';
import { Badge, NotConnectedBadge } from '../../components/ui/Badge';
import { Panel } from '../../components/ui/Panel';
import { fmtDateTime } from '../../lib/format';
import { ROLE_RANK } from '../../lib/labels';
import { DataError, toDataError } from '../../services/errors';
import { checkSnsChannel, getSnsChannels, type SnsChannel, type SnsChannelConfig, type SnsCheckResult } from '../../services/snsConnectionService';
import { useAsyncData } from '../collaboration/useAsyncData';
import { YouTubeStatsPanel } from './YouTubeStatsPanel';
import { SNS_GUIDE, snsCodeLabel, snsExpiryLabel, adStatusLabel } from './snsLogic';

type Checked = { checked_at: string; result: SnsCheckResult };

/** SNS 공식 API 연결 상태. 토큰 입력·게시 기능은 없다(토큰은 서버 환경변수로만 등록) */
export function SnsConnectionsPage() {
  const { profile } = useAuth();
  const isAdmin = hasMinRole(profile, ROLE_RANK.admin);
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1 className="page-title">계정 연결 확인</h1>
          <p className="muted">공식 API 계정 연결 확인 (읽기 전용). 이 화면에서는 게시·광고 집행을 하지 않습니다</p>
        </div>
        <Link className="btn" to="/publishing">업로드 준비</Link>
      </div>
      {isAdmin ? <><Connections /><YouTubeStatsPanel /></> : <div className="alert alert-info">연결 확인은 관리자(admin) 이상만 할 수 있습니다.</div>}
    </div>
  );
}

function Connections() {
  const load = useCallback(() => getSnsChannels(), []);
  const { data, error, loading } = useAsyncData(load);
  if (error) return <div className="alert alert-error" role="alert">{error.message}</div>;
  if (!data) return loading ? <div className="loading">불러오는 중…</div> : null;
  return <>{data.map((c) => <ChannelPanel key={c.channel} config={c} />)}</>;
}

function ChannelPanel({ config }: { config: SnsChannelConfig }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checked, setChecked] = useState<Checked | null>(null);
  const guide = SNS_GUIDE[config.channel];
  const r = checked?.result;

  const check = async (channel: SnsChannel) => {
    setBusy(true);
    setError(null);
    setChecked(null);
    try {
      setChecked(await checkSnsChannel(channel));
    } catch (e) {
      setError((e instanceof DataError ? e : toDataError(e)).message);
    } finally {
      setBusy(false);
    }
  };

  const badge = r?.status === 'connected' ? <Badge tone="good">읽기 연결 확인됨</Badge>
    : r?.status === 'failed' ? <Badge tone="critical">확인 실패</Badge>
      : config.configured && config.blocked ? <Badge tone="warning">토큰 등록됨 · 확인 차단</Badge>
      : config.configured ? <Badge tone="warning">토큰 등록됨 · 연결 미확인</Badge> : <NotConnectedBadge />;

  return (
    <Panel title={guide.name} subtitle={guide.account}
      actions={<>{badge} <button className="btn btn-sm" disabled={busy || !config.configured || config.blocked} onClick={() => void check(config.channel)}>{busy ? '확인 중…' : '연결 확인'}</button></>}>
      {config.blocked && <p className="small muted">{snsCodeLabel('URL_TOKEN_BLOCKED')}</p>}
      {error && <div className="alert alert-error" role="alert">{error}</div>}
      {r && (
        <div className={`alert ${r.status === 'connected' ? 'alert-success' : 'alert-warning'}`}>
          <div>{snsCodeLabel(r.code)} ({r.code}{r.api_code !== null && `, API ${r.api_code}`}) · {fmtDateTime(checked.checked_at)}</div>
          {r.account && <div>계정: {r.account.name} ({r.account.id})</div>}
          {r.missing_permissions.length > 0 && <div>빠진 권한: {r.missing_permissions.join(', ')}</div>}
          {r.account && <div>토큰 만료: {snsExpiryLabel(r.expires_at)}</div>}
          {r.historical_post_code && <div>기존 게시물 재조회: {r.historical_post_code === 'READ_VERIFIED' ? '성공(새 게시 없음)' : snsCodeLabel(r.historical_post_code)}</div>}
          {r.publish_code && <div>이미지 올리기 권한: {snsCodeLabel(r.publish_code)}</div>}
          {r.account && r.channel === 'facebook' && <div>이미지 올리기 권한: 미리 확인할 수 없음(올릴 때 확인)</div>}
          {r.account_status !== undefined && <div>광고 계정 상태: {adStatusLabel(r.account_status)} ({r.account_status})</div>}
        </div>
      )}
      {/* 이미 등록된 토큰은 새로 발급하지 말고 먼저 확인한다 */}
      {(!config.configured || r?.status === 'failed') && (
        <ol className="small">
          {guide.steps.map((s) => <li key={s.text}>{s.href ? <a href={s.href} target="_blank" rel="noreferrer">{s.text}</a> : s.text}</li>)}
          <li>
            <a href="https://app.netlify.com/projects/white2-ai-marketing/configuration/env" target="_blank" rel="noreferrer">Netlify 환경변수</a>에
            {' '}<code>{config.env.join(', ')}</code> 등록(비밀 값으로 표시) → 재배포 → 이 화면에서 “연결 확인”
          </li>
        </ol>
      )}
    </Panel>
  );
}
