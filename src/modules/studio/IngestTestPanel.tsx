import { useRef, useState } from 'react';
import { Badge } from '../../components/ui/Badge';
import { Panel } from '../../components/ui/Panel';
import { INGEST_TEST_FIXTURE, TEST_TITLE_PREFIX, isIngestTestTarget, type IngestTestOutcome } from '../../lib/studio/ingestTest';
import type { RenderAssets } from '../../lib/studio/render';
import type { StudioAsset } from '../../lib/studio/types';
import { ingestTestFixture } from '../../services/studioService';

/** 서버 허용 합성 PNG 1건 내부 적재 시험. 제목이 [시험] 으로 시작하는 열린 의뢰에서만 버튼 표시 */
export function IngestTestPanel({ contentId, title, stage, assets, renderAssets, onChanged }: {
  contentId: string;
  title: string;
  stage: string;
  assets: StudioAsset[];
  renderAssets: RenderAssets;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<IngestTestOutcome | null>(null);
  const inFlight = useRef(false);
  const target = isIngestTestTarget(title, stage);

  const run = async () => {
    if (inFlight.current) return; // 중복 클릭 방지(상태 반영 전 두 번째 클릭 포함)
    inFlight.current = true;
    setBusy(true);
    setOutcome(null);
    try {
      const r = await ingestTestFixture(contentId);
      setOutcome(r);
      if (r.ok) onChanged();
    } catch {
      setOutcome({ ok: false, message: '적재 시험을 시작할 수 없습니다(Supabase 연결 확인).' });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const ok = outcome?.ok ? outcome.result : null;
  const listed = ok ? assets.find((a) => a.id === ok.asset_id) : undefined;
  const preview = ok ? renderAssets.url(ok.asset_id) : null;

  return (
    <Panel title="내부 적재 시험(합성 PNG)" subtitle={`서버 허용 목록 fixture ${INGEST_TEST_FIXTURE.id} 1건만 전송 · 외부 전송·유료 호출 없음`}>
      {!target ? (
        <div className="muted small">
          제목이 “{TEST_TITLE_PREFIX}”로 시작하는 진행 중 의뢰에서만 표시됩니다. 시험하려면 목록의 “새 제작 의뢰”에서 제목을 “{TEST_TITLE_PREFIX} PNG 적재 시험”처럼 만드십시오.
        </div>
      ) : (
        <>
          <div className="row-gap">
            <button className="btn" disabled={busy} onClick={() => void run()}>{busy ? '적재 중…' : '합성 PNG 적재 시험'}</button>
            <span className="muted small">SHA-256 {INGEST_TEST_FIXTURE.sha256.slice(0, 12)}… · 8×8 회색</span>
          </div>
          {outcome && !outcome.ok && <div className="alert alert-error" role="alert">{outcome.message}</div>}
          {ok && (
            <div className="small" role="status">
              <div className="row-gap">
                <Badge tone="good">서버 검증됨</Badge>
                {ok.reused && <Badge tone="info">기존 적재 재사용</Badge>}
                {listed ? <Badge tone={listed.sha256_source === 'server_verified' ? 'good' : 'warning'}>자산 목록 반영 · {listed.sha256_source ?? '상태 미확인'}</Badge>
                  : <Badge tone="warning">자산 목록 새로고침 대기</Badge>}
              </div>
              <ul className="compact-list">
                <li>asset_id: <code>{ok.asset_id}</code></li>
                <li>서버 검증 SHA-256: <code>{ok.sha256}</code></li>
                <li>Storage 경로: <code>content-studio/{ok.storage_path}</code></li>
                <li>미리보기·내보내기: 위 “제작” 편집기 → 배경 이미지에서 이 자산(기타) 선택 → 미리보기 확인 → 새 버전 저장 → 현재 버전 PNG 내려받기</li>
              </ul>
              {preview && <img src={preview} alt="적재된 합성 PNG(비공개 저장소에서 내려받음)" width={64} height={64} style={{ imageRendering: 'pixelated' }} />}
            </div>
          )}
        </>
      )}
    </Panel>
  );
}
