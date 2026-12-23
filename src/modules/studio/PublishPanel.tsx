import { useState } from 'react';
import { Badge } from '../../components/ui/Badge';
import { Panel } from '../../components/ui/Panel';
import { fmtDateTime } from '../../lib/format';
import { CHANNEL_LABELS, CHANNEL_RATIOS, CHANNEL_TIER, PUBLISH_CHANNELS, RATIO_LABELS } from '../../lib/studio/formats';
import { gateReasonLabel } from '../../lib/studio/lint';
import type { PublishChannel, PublishPlan, StudioDetail } from '../../lib/studio/types';
import { cancelPublishPlan, savePublishPlan, withdrawApproval } from '../../services/studioService';
import { DataError, toDataError } from '../../services/errors';

const WARN_LABELS: Record<string, string> = {
  CHANNEL_PERMISSION_UNVERIFIED: '조건부 채널: 권한·API 승인 확인 전',
};
const warnLabel = (w: string) =>
  w.startsWith('RATIO_NOT_RECOMMENDED:') ? `권장 비율 아님(${w.split(':').slice(1).join(':')})` : WARN_LABELS[w] ?? w;

/**
 * 승인 이후: 발행 가능 판정(실패 시 닫힘) · 승인 매니페스트 · 승인 철회 · 발행 준비(데이터만).
 * 실제 게시·계정 연결·자동 발행은 Phase 5 이후(관리자 승인 필요) — 이 화면은 "미연동".
 */
export function PublishPanel({ d, channel, setChannel, canEdit, canAdmin, onChanged }: { d: StudioDetail; channel: PublishChannel; setChannel: (c: PublishChannel) => void; canEdit: boolean; canAdmin: boolean; onChanged: () => void }) {
  const check = d.publish_check ?? null;
  const manifest = (d.manifests ?? []).find((m) => m.version_id === d.content.current_version_id) ?? null;
  const pageCount = manifest?.page_count ?? 1;
  const ratio = d.versions.find((v) => v.id === d.content.current_version_id)?.body.format.ratio;
  const [caption, setCaption] = useState('');
  const [tags, setTags] = useState('');
  const [link, setLink] = useState('');
  const [cta, setCta] = useState('');
  const [account, setAccount] = useState('');
  const [order, setOrder] = useState('');
  const [when, setWhen] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DataError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const run = async (fn: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
      if (done) setNotice(done);
      onChanged();
    } catch (e) {
      setError(e instanceof DataError ? e : toDataError(e));
    } finally {
      setBusy(false);
    }
  };

  const save = () => {
    const pageOrder = order.trim() ? order.split(/[,\s]+/).filter(Boolean).map(Number) : [];
    return run(() => savePublishPlan(d.content.id, {
      channel, caption, account_ref: account, language: 'ko', cta, link_url: link,
      hashtags: tags.split(/[\s,]+/).map((t) => t.trim()).filter(Boolean),
      page_order: pageOrder, scheduled_at: when ? new Date(when).toISOString() : null,
    }), '발행 준비를 저장했습니다(실제 게시는 미연동).');
  };

  const plans = d.publish_plans ?? [];
  const saved = plans.find((p) => p.status === 'draft');
  const reuse = (p: PublishPlan) => {
    setCaption(p.caption);
    setTags(p.hashtags.join(' '));
    setLink(p.link_url ?? '');
    setCta(p.cta ?? '');
    setOrder(p.page_order.join(','));
  };
  const recommended = CHANNEL_RATIOS[channel];

  return (
    <Panel title="발행 준비" subtitle="승인된 버전의 불변 매니페스트 기준. 실제 게시·계정 연결·자동 발행: 미연동(Phase 5, 관리자 승인 후)">
      {error && <div className="alert alert-error" role="alert">{error.message}</div>}
      {notice && <div className="alert alert-success">{notice}</div>}
      {check && (
        <div className={`alert ${check.ok ? 'alert-success' : 'alert-warning'}`}>
          {check.ok ? '발행 가능 판정 통과: 승인 매니페스트·본문 해시·자산 저장 객체·서버 SHA-256 확인' : <>발행 불가: {check.reasons.map(gateReasonLabel).join(', ')}</>}
        </div>
      )}
      {manifest && (
        <div className="muted small">
          승인 매니페스트 {manifest.manifest_sha256.slice(0, 16)}… · {manifest.page_count}페이지 · 자산 {manifest.asset_count}개 · {fmtDateTime(manifest.created_at)}
          {manifest.revoked_at && <> · <Badge tone="critical">철회 {fmtDateTime(manifest.revoked_at)}</Badge> {manifest.revoke_reason}</>}
        </div>
      )}

      {plans.length > 0 && (
        <div className="table-scroll">
          <table className="data-table">
            <thead><tr><th>채널</th><th>계정(표시용)</th><th>문구</th><th>순서</th><th>예정</th><th>상태</th><th /></tr></thead>
            <tbody>
              {plans.map((p) => (
                <tr key={p.id}>
                  <td>{CHANNEL_LABELS[p.channel]}{(p.warnings ?? []).length > 0 && <div className="muted small">{(p.warnings ?? []).map(warnLabel).join(', ')}</div>}</td>
                  <td>{p.account_ref ?? '-'}</td>
                  <td className="small">{p.caption}{p.hashtags.length > 0 && <div className="muted">{p.hashtags.join(' ')}</div>}</td>
                  <td>{p.page_order.join(', ')}</td>
                  <td className="small">{p.scheduled_at ? fmtDateTime(p.scheduled_at) : '-'}</td>
                  <td><Badge tone={p.status === 'draft' ? 'info' : 'neutral'}>{p.status === 'draft' ? '준비(미게시)' : '취소'}</Badge></td>
                  <td>{canEdit && p.status === 'draft' && <button className="btn btn-sm" disabled={busy} onClick={() => run(() => cancelPublishPlan(p.id))}>취소</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {canEdit && check?.ok && (
        <div className="form-grid">
          {saved && <div className="span-2"><button className="btn btn-sm" onClick={() => reuse(saved)}>저장된 문구 불러오기({CHANNEL_LABELS[saved.channel]})</button></div>}
          <label>채널
            <select value={channel} onChange={(e) => setChannel(e.target.value as PublishChannel)}>
              {PUBLISH_CHANNELS.map((c) => <option key={c} value={c}>{CHANNEL_LABELS[c]}{CHANNEL_TIER[c] === 'priority' ? '' : ' — 권한 확인 전'}</option>)}
            </select>
          </label>
          <label>계정(표시용 이름, 자격 증명 입력 금지)<input value={account} maxLength={100} onChange={(e) => setAccount(e.target.value)} placeholder="예: 본점 인스타그램" /></label>
          <label className="span-2">게시 문구(2,200자, 금지 표현 검사)<textarea rows={3} value={caption} maxLength={2200} onChange={(e) => setCaption(e.target.value)} /></label>
          <label>해시태그(공백 구분, 30개 이하)<input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="#스케일링 #잇몸관리" /></label>
          <label>링크(https)<input value={link} maxLength={500} onChange={(e) => setLink(e.target.value)} placeholder="https://" /></label>
          <label>행동 유도 문구<input value={cta} maxLength={60} onChange={(e) => setCta(e.target.value)} /></label>
          <label>이미지 순서(쉼표, 비우면 1~{pageCount})<input value={order} onChange={(e) => setOrder(e.target.value)} placeholder={Array.from({ length: pageCount }, (_, i) => i + 1).join(',')} /></label>
          <label>발행 예정 시각(선택)<input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} /></label>
          <div className="muted small span-2">
            권장 비율: {recommended.map((r) => RATIO_LABELS[r]).join(', ')}{ratio && !recommended.includes(ratio as never) ? ` — 현재 ${ratio} 는 권장 아님(경고만, 공식 사양 재확인 필요)` : ''}
          </div>
          <div className="span-2 row-gap"><button className="btn btn-primary" disabled={busy} onClick={() => void save()}>발행 준비 저장</button><span className="muted small">실제 게시: 미연동</span></div>
        </div>
      )}

      {canAdmin && d.brief.stage === 'approved' && (
        <div className="form-grid">
          <label className="span-2">승인 철회 사유(가격 변경·자산 교체 등)<input value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} /></label>
          <div className="span-2 row-gap">
            <button className="btn btn-danger" disabled={busy || reason.trim().length < 2}
              onClick={() => { if (confirm('승인을 철회할까요? 발행 가능 상태와 발행 준비가 모두 취소됩니다.')) void run(() => withdrawApproval(d.content.id, reason.trim()), '승인을 철회했습니다.'); }}>승인 철회</button>
            <span className="muted small">철회 후에만 자산 삭제·재작업 가능</span>
          </div>
        </div>
      )}
    </Panel>
  );
}
