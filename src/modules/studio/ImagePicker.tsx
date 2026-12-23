import { useState } from 'react';
import { Badge } from '../../components/ui/Badge';
import type { LayoutPage, StudioAsset } from '../../lib/studio/types';
import { SLOT_LABELS, blockedReason, isTestImage, placeReason, slotsOf, type ImageSlot } from './imageChoice';
import { assetLabel } from './studioLogic';
import type { AssetUrls } from './useAssetUrls';

/** 등록된 이미지를 눈으로 보고 골라 현재 페이지의 배경·사진 칸에 넣는다. 저장은 편집기의 ‘새 버전으로 저장’이 한다 */
export function ImagePicker({ assets, urls, page, pageNo, onApply }: {
  assets: StudioAsset[];
  urls: AssetUrls;
  page: LayoutPage;
  pageNo: number;
  onApply: (slot: ImageSlot, assetId: string | null) => void;
}) {
  const [pickedId, setPickedId] = useState<string | null>(null);
  const list = assets.filter((a) => slotsOf(a).length > 0);
  const picked = list.find((a) => a.id === pickedId) ?? null;
  const usedAs = (id: string) => (['background', 'photo'] as const).filter((s) => page[s]?.asset_id === id);
  const view = (a: StudioAsset, large = false) => {
    if (a.is_mock) return <span className="studio-pick-empty">모의 무늬(파일 없음)</span>;
    const url = urls.url(a.id);
    if (url) return <img src={url} alt={large ? `${assetLabel(a)} 크게 보기` : ''} />;
    return <span className="studio-pick-empty">{!a.storage_path ? '파일 없음' : urls.load(a.id) === 'failed' ? '불러오기 실패' : '불러오는 중…'}</span>;
  };
  const failed = !!picked?.storage_path && !picked.is_mock && urls.load(picked.id) === 'failed';
  const reason = picked && blockedReason(picked);

  return (
    <section className="studio-picker" aria-label="이미지 선택">
      <div><b>이미지 선택</b> <span className="muted small">고른 뒤 {pageNo}페이지에 넣으면 미리보기에 바로 보입니다. AI 이미지 생성은 미연동입니다.</span></div>
      {list.length === 0 ? (
        <div className="muted small">쓸 수 있는 이미지가 없습니다. 아래 ‘자산’에서 파일을 올리면 여기에 나타납니다.</div>
      ) : (
        <div className="studio-pick-grid">
          {list.map((a) => (
            <button key={a.id} type="button" className="studio-pick" aria-pressed={a.id === pickedId} onClick={() => setPickedId(a.id)}>
              <span className="studio-pick-thumb">{view(a)}</span>
              <span className="small">{isTestImage(a) ? '[시험] ' : ''}{assetLabel(a)}</span>
              {usedAs(a.id).map((s) => <Badge key={s} tone="info">{SLOT_LABELS[s]} 사용 중</Badge>)}
              {blockedReason(a) && <Badge tone="warning">{blockedReason(a)}</Badge>}
            </button>
          ))}
        </div>
      )}
      {picked && (
        <div className="studio-pick-detail">
          <div className="studio-pick-large">{view(picked, true)}</div>
          <div className="studio-pick-info">
            <span className="small">{assetLabel(picked)}{picked.width && !picked.is_mock ? ` · ${picked.width}×${picked.height}` : ''}</span>
            {picked.is_mock && <Badge tone="warning">모의 · 실제 이미지 아님 · 승인 불가</Badge>}
            {isTestImage(picked) && <Badge tone="warning">시험 이미지 · 실제 제작물 아님</Badge>}
            {reason && <div className="alert alert-warning">{reason} — 디자인에 넣을 수 없습니다. 아래 ‘자산’에서 상태를 확인하십시오.</div>}
            {failed && (
              <div className="alert alert-error" role="alert">
                이미지를 불러오지 못했습니다. <button type="button" className="btn btn-sm" onClick={() => urls.retry(picked.id)}>다시 불러오기</button>
              </div>
            )}
            <div className="row-gap">
              {slotsOf(picked).map((s) => (page[s]?.asset_id === picked.id
                ? <button key={s} type="button" className="btn btn-sm" onClick={() => onApply(s, null)}>{SLOT_LABELS[s]}에서 빼기</button>
                : <button key={s} type="button" className="btn btn-sm btn-primary" disabled={!!placeReason(picked, urls)} onClick={() => onApply(s, picked.id)}>{SLOT_LABELS[s]}에 넣기</button>))}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
