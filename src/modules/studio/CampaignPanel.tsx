import { useCallback, useEffect, useState, type FormEvent, type MouseEvent } from 'react';
import { Link } from 'react-router-dom';
import { hasMinRole, useAuth } from '../../auth/AuthContext';
import { Badge } from '../../components/ui/Badge';
import { Panel } from '../../components/ui/Panel';
import { fmtDateTime } from '../../lib/format';
import { ROLE_RANK } from '../../lib/labels';
import { CHANNEL_LABELS } from '../../lib/studio/formats';
import type { Channel } from '../../lib/studio/types';
import { DataError, toDataError } from '../../services/errors';
import { cancelCampaign, listCampaigns, retryCampaign, startCampaign, type Campaign } from '../../services/studioService';
import { useAsyncData } from '../collaboration/useAsyncData';
import { campaignSteps, campaignView } from './campaignLogic';

const CHANNELS: Channel[] = ['instagram_feed', 'instagram_story', 'facebook_page', 'threads'];
const lines = (s: string) => s.split('\n').map((x) => x.trim()).filter(Boolean);

/** 지시 1개로 제작: GPT(카드 문구)·Claude(게시글) 동시 제작 → 교차 검수 → 최종 점검 → 게시 준비 */
export function CampaignPanel({ onLeave }: { onLeave: (e: MouseEvent) => void }) {
  const { profile } = useAuth();
  const canEdit = hasMinRole(profile, ROLE_RANK.editor);
  const canDelegate = hasMinRole(profile, ROLE_RANK.admin);
  const load = useCallback(() => listCampaigns(), []);
  const { data, error: loadError, reload } = useAsyncData(load);
  const [directive, setDirective] = useState('');
  const [channel, setChannel] = useState<Channel>('instagram_feed');
  const [pages, setPages] = useState(5);
  const [required, setRequired] = useState('');
  const [prices, setPrices] = useState('');
  const [auto, setAuto] = useState(true);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const active = data?.some((c) => c.status === 'producing' || c.status === 'checking') ?? false;

  useEffect(() => {
    if (!active) return;
    const t = setInterval(reload, 30_000);
    return () => clearInterval(t);
  }, [active, reload]);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      reload();
      return true;
    } catch (e) {
      setError((e instanceof DataError ? e : toDataError(e)).message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await run(() => startCampaign({ directive: directive.trim(), channel, page_count: pages, required_copy: lines(required),
      price_terms: lines(prices), auto_approve: canDelegate && auto }));
    if (ok) {
      setDirective('');
      setRequired('');
      setPrices('');
    }
  };

  return (
    <Panel title="지시 하나로 만들기" subtitle="GPT가 카드 문구를, Claude가 게시글을 동시에 만들고 서로 검수합니다. 문제가 있을 때만 알려 드립니다.">
      {loadError && (
        <div className="alert alert-warning" role="alert">
          {loadError.kind === 'schema_missing' ? '자동 제작 기능이 아직 운영 DB에 적용되지 않았습니다.' : loadError.message}
        </div>
      )}
      {canEdit && (
        <form className="form-grid" onSubmit={(e) => void submit(e)}>
          <label className="span-2">
            지시
            <textarea value={directive} onChange={(e) => setDirective(e.target.value)} rows={3} minLength={10} maxLength={2000} required
              placeholder="예: 겨울철 시린 이가 고민인 직장인에게 검진을 권하는 카드뉴스를 만들어줘" />
          </label>
          <label>
            올릴 곳
            <select value={channel} onChange={(e) => setChannel(e.target.value as Channel)}>
              {CHANNELS.map((c) => <option key={c} value={c}>{CHANNEL_LABELS[c]}</option>)}
            </select>
          </label>
          <label>
            장수
            <input type="number" min={1} max={8} value={pages} onChange={(e) => setPages(Number(e.target.value))} />
          </label>
          <label>
            꼭 들어갈 문구 (선택, 한 줄에 하나)
            <textarea value={required} onChange={(e) => setRequired(e.target.value)} rows={2} />
          </label>
          <label>
            가격·조건 (선택, 한 줄에 하나)
            <textarea value={prices} onChange={(e) => setPrices(e.target.value)} rows={2} />
          </label>
          {canDelegate && (
            <label className="check">
              <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} /> AI가 모두 통과시키면 제 승인 없이 게시 준비까지 진행
            </label>
          )}
          <div className="row-gap span-2">
            <button className="btn btn-primary" type="submit" disabled={busy}>{busy ? '처리 중…' : '지시 보내기'}</button>
            <span className="muted small">사진 없는 문자 카드로 만듭니다. AI는 문구와 배치를 검수하며 완성 이미지를 직접 보지는 않습니다. <b>실제 업로드는 미연동</b>입니다.</span>
          </div>
        </form>
      )}
      {error && <div className="alert alert-error" role="alert">{error}</div>}
      {data?.map((c) => (
        <CampaignRow key={c.id} c={c} busy={busy} canEdit={canEdit} canCancel={canDelegate} onLeave={onLeave} note={notes[c.id] ?? ''}
          onNote={(v) => setNotes((n) => ({ ...n, [c.id]: v }))}
          onRetry={() => void run(() => retryCampaign(c.id, notes[c.id] ?? ''))}
          onCancel={() => void run(() => cancelCampaign(c.id))} />
      ))}
    </Panel>
  );
}

function CampaignRow(p: { c: Campaign; busy: boolean; canEdit: boolean; canCancel: boolean; onLeave: (e: MouseEvent) => void; note: string; onNote: (v: string) => void; onRetry: () => void; onCancel: () => void }) {
  const { c } = p;
  const v = campaignView(c);
  return (
    <div className="campaign-row" data-testid="campaign">
      <div className="row-gap">
        <Link to={`/content-studio/${c.content_id}`} onClick={p.onLeave}>{c.title}</Link>
        <Badge tone={v.tone}>{v.label}</Badge>
        <span className="muted small">{CHANNEL_LABELS[c.channel as Channel]} · {c.round}회차 · {fmtDateTime(c.updated_at)}</span>
        {p.canCancel && (v.open) && <button className="btn" disabled={p.busy} onClick={p.onCancel}>중단</button>}
      </div>
      {v.open && <div className="muted small">{campaignSteps(c).join(' · ')}</div>}
      {v.needsAnswer && (
        <>
          <div className="alert alert-warning" style={{ whiteSpace: 'pre-line' }}>{c.status === 'blocked' ? c.blocked_reason : 'AI 제작과 검수가 끝났습니다. 제목을 눌러 확인하고 승인하거나, 고칠 점을 적어 주십시오.'}</div>
          {p.canEdit && (
            <div className="row-gap">
              <input value={p.note} onChange={(e) => p.onNote(e.target.value)} maxLength={500} placeholder="답변이나 수정 방향" aria-label="답변이나 수정 방향" />
              <button className="btn btn-primary" disabled={p.busy} onClick={p.onRetry}>반영해서 다시 만들기</button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
