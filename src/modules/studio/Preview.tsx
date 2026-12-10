import { useEffect, useMemo } from 'react';
import { renderPage, type RenderAssets } from '../../lib/studio/render';
import type { LayoutDoc } from '../../lib/studio/types';

/** 페이지 미리보기. 렌더러가 모든 문자열을 escape 하므로 innerHTML 사용 */
export function PagePreview({ doc, index, assets, maxWidth = 420, onOverflow }: {
  doc: LayoutDoc;
  index: number;
  assets: RenderAssets;
  maxWidth?: number;
  onOverflow?: (fields: string[]) => void;
}) {
  const r = useMemo(() => renderPage(doc, index, assets), [doc, index, assets]);
  useEffect(() => onOverflow?.(r.overflow), [r.overflow, onOverflow]);
  return (
    <figure className="studio-preview" style={{ maxWidth, aspectRatio: `${doc.format.width} / ${doc.format.height}` }}>
      <div className="studio-preview-canvas" dangerouslySetInnerHTML={{ __html: r.svg }} />
      {r.overflow.length > 0 && <figcaption className="studio-overflow">글자가 칸을 넘칩니다: {r.overflow.join(', ')}</figcaption>}
    </figure>
  );
}
