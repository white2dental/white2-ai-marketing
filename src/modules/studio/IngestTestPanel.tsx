import { useEffect, useState } from 'react';
import { Badge } from '../../components/ui/Badge';
import { Panel } from '../../components/ui/Panel';
import { INGEST_TEST_FIXTURE, NOT_TEST_MESSAGE, ingestPreview, ingestRunner, isIngestTestTarget, type IngestTestOutcome } from '../../lib/studio/ingestTest';
import type { RenderAssets } from '../../lib/studio/render';
import type { StudioAsset } from '../../lib/studio/types';
import { ingestTestFixture, studioIsTest } from '../../services/studioService';

/** 서버 허용 합성 PNG 1건 내부 적재 시험. 공식 시험 의뢰(서버 표식 studio_is_test)의 열린 단계에서만 버튼 표시 */
export function IngestTestPanel({ contentId, stage, assets, renderAssets, onChanged }: {
  contentId: string;
  stage: string;
  assets: StudioAsset[];
  renderAssets: RenderAssets;
  onChanged: () => void;
}) {
  const [marker, setMarker] = useState<boolean | 'error' | null>(null);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<IngestTestOutcome | null>(null);
  useEffect(() => {
    let live = true;
    studioIsTest(contentId).then((v) => live && setMarker(v === true), () => live && setMarker('error'));
    return () => { live = false; };
  }, [contentId]);
  // 재렌더에도 같은 실행기(의뢰가 바뀌면 key 로 새 패널) → 연속 클릭은 진행 중 요청 1건으로 합쳐짐
  const [runner] = useState(() => ingestRunner(() => ingestTestFixture(contentId)));

  const run = async () => {
    setBusy(true);
    setOutcome(null);
    setOutcome(await runner(onChanged));
    setBusy(false);
  };

  const ok = outcome?.ok ? outcome.result : null;
  const pv = ok ? ingestPreview(ok, assets, (id) => renderAssets.url(id)) : null;

  return (
    <Panel title="내부 적재 시험(합성 PNG)" subtitle={`서버 허용 목록 fixture ${INGEST_TEST_FIXTURE.id} 1건만 전송 · 외부 전송·유료 호출 없음`}>
      {marker === null ? <div className="muted small">시험 의뢰 표식 확인 중…</div>
        : marker === 'error' ? <div className="alert alert-error" role="alert">시험 의뢰 표식을 확인하지 못했습니다(미적용 DB 또는 연결 오류). 적재 버튼을 표시하지 않습니다.</div>
        : !isIngestTestTarget(marker, stage) ? <div className="muted small">{marker ? '종료된 단계에서는 적재할 수 없습니다.' : NOT_TEST_MESSAGE}</div>
        : (
        <>
          <div className="row-gap">
            <Badge tone="warning">TEST 의뢰</Badge>
            <button className="btn" disabled={busy} onClick={() => void run()}>{busy ? '적재 중…' : '합성 PNG 적재 시험'}</button>
            <span className="muted small">SHA-256 {INGEST_TEST_FIXTURE.sha256.slice(0, 12)}… · 8×8 회색</span>
          </div>
          {outcome && !outcome.ok && <div className="alert alert-error" role="alert">{outcome.message}</div>}
          {ok && pv && (
            <div className="small" role="status">
              <div className="row-gap">
                <Badge tone="good">서버 검증됨</Badge>
                {ok.reused && <Badge tone="info">기존 적재 재사용</Badge>}
                {pv.listed ? <Badge tone={pv.verified ? 'good' : 'warning'}>자산 목록 반영{pv.verified ? '' : ' · 검증 상태 불일치'}</Badge>
                  : <Badge tone="warning">자산 목록 새로고침 대기</Badge>}
              </div>
              <ul className="compact-list">
                <li>asset_id: <code>{ok.asset_id}</code></li>
                <li>서버 검증 SHA-256: <code>{ok.sha256}</code></li>
                <li>Storage 경로: <code>content-studio/{ok.storage_path}</code></li>
                <li>미리보기·내보내기: 위 “제작” 편집기 → 배경 이미지에서 이 자산 선택 → 미리보기 확인 → 새 버전 저장 → 현재 버전 PNG 내려받기</li>
              </ul>
              {pv.url && <img src={pv.url} alt="적재된 합성 PNG(비공개 저장소에서 내려받음)" width={64} height={64} style={{ imageRendering: 'pixelated' }} />}
            </div>
          )}
        </>
      )}
    </Panel>
  );
}
