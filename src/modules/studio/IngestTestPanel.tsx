import { useEffect, useState } from 'react';
import { Badge } from '../../components/ui/Badge';
import { Panel } from '../../components/ui/Panel';
import { INGEST_FIXTURE, canIngestTest } from '../../lib/studio/ingestTest';
import type { RenderAssets } from '../../lib/studio/render';
import { ingestTestPng, studioIsTest } from '../../services/studioService';
import { toDataError } from '../../services/errors';

const messageOf = (e: unknown) => (e instanceof Error ? e : toDataError(e)).message;

/** 공식 시험 의뢰(studio_is_test)에서만 보이는 합성 PNG 적재. 일반 의뢰에는 아무것도 표시하지 않는다 */
export function IngestTestPanel({ contentId, stage, renderAssets, onChanged }: {
  contentId: string; stage: string; renderAssets: RenderAssets; onChanged: () => void;
}) {
  const [marker, setMarker] = useState<unknown>(null);
  const [assetId, setAssetId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    studioIsTest(contentId).then((v) => alive && setMarker(v), (e) => alive && setError(`시험 의뢰 여부 확인 실패: ${messageOf(e)}`));
    return () => { alive = false; };
  }, [contentId]);

  const run = async () => {
    setBusy(true);
    setError(null);
    setAssetId(null);
    try {
      setAssetId(await ingestTestPng(contentId));
      onChanged();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };

  const allowed = canIngestTest(marker, stage);
  if (!allowed && !error) return null;
  const url = assetId && renderAssets.url(assetId);
  return (
    <Panel title="합성 PNG 적재 시험" subtitle={`공식 시험 의뢰 전용 · 비환자 고정 이미지 ${INGEST_FIXTURE.id} 1개`}>
      {error && <div className="alert alert-error" role="alert">{error}</div>}
      {allowed && <button className="btn" disabled={busy} onClick={() => void run()}>{busy ? '적재 중…' : '합성 PNG 적재'}</button>}
      {assetId && (
        <div className="small" role="status">
          <Badge tone="good">서버 검증·재조회 확인</Badge> <code>{assetId}</code>
          <div>{url ? <img src={url} alt="적재된 합성 PNG" width={64} height={64} /> : '미리보기를 불러오는 중입니다(계속 보이지 않으면 새로고침).'}</div>
          <div className="muted">제작 단계의 배경 이미지에서 이 자산(기타)을 선택해 새 버전으로 저장하면, 검수 단계의 현재 버전에서 PNG로 내려받을 수 있습니다.</div>
        </div>
      )}
    </Panel>
  );
}
