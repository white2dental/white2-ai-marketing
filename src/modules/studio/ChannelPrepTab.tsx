import { useState } from 'react';
import { Badge } from '../../components/ui/Badge';
import { Panel } from '../../components/ui/Panel';
import { copyText, downloadPages } from '../../lib/studio/export';
import { CHANNEL_LABELS, CHANNEL_LIMITS, CHANNEL_RATIOS, PUBLISH_CHANNELS, fmtFormat } from '../../lib/studio/formats';
import { referencedAssetIds } from '../../lib/studio/lint';
import { derive } from '../../lib/studio/postPackage';
import type { RenderAssets } from '../../lib/studio/render';
import type { PublishChannel, StudioDetail, StudioVersion } from '../../lib/studio/types';
import { channelStatus, defaultChannel, draftCopy } from './channelPrep';
import { PostPackagePanel } from './PostPackagePanel';
import { PublishPanel } from './PublishPanel';

/**
 * 게시 준비: 채널 선택 → 규격·준비 상태 확인 → 문구 복사 → 내보내기.
 * 승인본은 기존 게시용 패키지(승인 매니페스트·SHA-256 확인)로만, 그 밖에는 초안 표시가 붙은 이미지로만 내보낸다.
 */
export function ChannelPrepTab({ d, assets, canEdit, canAdmin, onChanged }: {
  d: StudioDetail; assets: RenderAssets; canEdit: boolean; canAdmin: boolean; onChanged: () => void;
}) {
  const [channel, setChannel] = useState<PublishChannel>(() => defaultChannel(d));
  const { stage } = d.brief;
  const current = d.versions.find((v) => v.id === d.content.current_version_id) ?? null;

  return (
    <>
      <Panel title="채널 선택" subtitle={`${current ? `현재 결과물 v${current.version_no} · ${fmtFormat(current.body.format)} · ${current.body.pages.length}장` : '아직 결과물이 없습니다'} · 실제 게시: 미연동`}>
        <div className="table-scroll">
          <table className="data-table">
            <thead><tr><th>채널</th><th>권장 비율</th><th>이미지·게시글 한도</th><th>준비 상태</th></tr></thead>
            <tbody>
              {PUBLISH_CHANNELS.map((c) => {
                const s = channelStatus(d, c, derive(d, undefined, undefined, c).text), l = CHANNEL_LIMITS[c];
                return (
                  <tr key={c}>
                    <td><label className="check" style={{ display: 'flex' }}><input type="radio" style={{ width: 'auto', flex: 'none' }} name="prep-channel" checked={c === channel} onChange={() => setChannel(c)} /> {CHANNEL_LABELS[c]}</label></td>
                    <td>{CHANNEL_RATIOS[c].join(', ')}</td>
                    <td className="small">이미지 {l.images ? `${l.images}장` : '미확인'} · 글 {l.text ? `${l.text.toLocaleString()}자` : l.note ? '해당 없음' : '미확인'}{l.note && <div className="muted">{l.note}</div>}</td>
                    <td><Badge tone={s.tone}>{s.label}</Badge>{s.warnings.map((w) => <div key={w} className="small">경고 · {w}</div>)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="muted small">비율과 한도는 참고값이며 경고만 합니다. 게시 연동 전에 공식 사양을 다시 확인해야 합니다.</div>
      </Panel>
      {stage === 'approved' ? <PostPackagePanel key={channel} d={d} channel={channel} />
        : current && <DraftPanel v={current} title={d.content.title} withdrawn={stage === 'withdrawn'} assets={assets} />}
      {(stage === 'approved' || stage === 'withdrawn') && <PublishPanel d={d} channel={channel} setChannel={setChannel} canEdit={canEdit} canAdmin={canAdmin} onChanged={onChanged} />}
    </>
  );
}

function DraftPanel({ v, title, withdrawn, assets }: { v: StudioVersion; title: string; withdrawn: boolean; assets: RenderAssets }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const text = draftCopy(v.body);
  const missing = referencedAssetIds(v.body).some((id) => !assets.isMock(id) && !assets.url(id));
  const act = async (fn: () => Promise<string>) => {
    setBusy(true);
    setNote('');
    try {
      setNote(await fn());
    } catch (e) {
      setNote(`내보내기 실패: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Panel title="초안 확인용" subtitle="승인되면 이 자리에서 게시용 패키지를 받습니다">
      <div className="alert alert-warning" role="status">내부 초안 — 외부 게시 금지 ({withdrawn ? '승인 철회됨' : '승인 전'})</div>
      <div className="row-gap">
        <button className="btn" disabled={busy || missing} onClick={() => void act(async () => (await downloadPages(v, title, assets, false, 'png'), '초안 이미지를 내려받았습니다.'))}>초안 이미지 받기(PNG {v.body.pages.length}장)</button>
        <button className="btn" disabled={busy} onClick={() => void act(async () => ((await copyText(text)) ? '초안 문구를 복사했습니다.' : '자동 복사가 막혔습니다. 아래 글을 직접 선택해 복사하십시오.'))}>초안 문구 복사</button>
        <span className="muted small" aria-live="polite">{note || (missing ? '이미지를 불러오지 못해 아직 받을 수 없습니다.' : '')}</span>
      </div>
      <textarea readOnly rows={6} value={text} aria-label="초안 문구" style={{ width: '100%' }} />
    </Panel>
  );
}
