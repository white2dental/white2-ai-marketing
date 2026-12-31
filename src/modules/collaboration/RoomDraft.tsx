import { useEffect, useState } from 'react';
import type { LayoutDoc } from '../../lib/studio/types';
import { loadDraft, type RoomDraftData } from '../../services/roomService';
import type { Campaign } from '../../services/studioService';
import { PagePreview } from '../studio/Preview';
import { useAssetUrls } from '../studio/useAssetUrls';

const NO_FILES: never[] = [];

/** 단톡방에 올라온 초안: 카드 이미지와 게시글. 자동 제작본은 사진 없는 문자 카드다 */
export function RoomDraft({ campaign: c, label, onShown }: { campaign: Campaign; label: string; onShown?: () => void }) {
  const [draft, setDraft] = useState<RoomDraftData | 'failed' | null>(null);
  const assets = useAssetUrls(NO_FILES);
  useEffect(() => {
    let alive = true;
    loadDraft(c.id, c.content_id).then((d) => { if (alive) setDraft(d); }, () => { if (alive) setDraft('failed'); });
    return () => { alive = false; };
  }, [c.id, c.content_id, c.updated_at]);

  const shown = !!draft && draft !== 'failed';
  useEffect(() => { if (shown) onShown?.(); }, [shown, onShown]);

  if (draft === 'failed') return <p className="small error-cell">초안을 불러오지 못했습니다. 새로고침하거나 결과 보기에서 확인해 주세요.</p>;
  if (!draft) return <p className="muted small">초안을 불러오는 중…</p>;
  const { body, post } = draft;
  return (
    <div className="room-draft" data-testid="room-draft">
      {body ? (
        <div className="room-draft-pages" role="group" aria-label={`${label} 이미지 ${body.pages.length}장`} tabIndex={body.pages.length > 1 ? 0 : undefined}>
          {body.pages.map((_: LayoutDoc['pages'][number], i: number) => <PagePreview key={i} doc={body} index={i} assets={assets} maxWidth={body.pages.length > 1 ? 240 : 340} />)}
        </div>
      ) : <p className="muted small">아직 만들어진 이미지가 없습니다.</p>}
      {post && (
        <details>
          <summary>게시글 보기</summary>
          <p className="small pre-wrap">{[post.caption, post.hashtags?.map((t) => (t.startsWith('#') ? t : `#${t}`)).join(' ')].filter(Boolean).join('\n\n')}</p>
        </details>
      )}
    </div>
  );
}
