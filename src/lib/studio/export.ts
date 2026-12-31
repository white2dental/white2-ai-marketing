import { renderPage, withDraftMark, type RenderAssets } from './render';
import type { StudioVersion } from './types';

/**
 * 결과물 내보내기(브라우저). 렌더링은 화면에서만 하며 외부로 보내지 않는다.
 * SVG 안의 이미지는 blob:/data: URL 이므로 캔버스가 오염되지 않고 PNG/JPG 로 변환할 수 있다.
 */
export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 클립보드 복사. 권한이 없거나 지원하지 않으면 false */
export const copyText = (s: string): Promise<boolean> =>
  Promise.resolve().then(() => navigator.clipboard.writeText(s)).then(() => true, () => false);

export const svgBlob = (svg: string) => new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });

async function loadImage(src: string, failMessage: string): Promise<HTMLImageElement> {
  const img = new Image();
  img.decoding = 'async';
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error(failMessage));
    img.src = src;
  });
  return img;
}

/** 로컬 이미지 1장을 원본 크기 그대로 PNG data: URL 로 바꾼다 */
async function imageToDataUrl(src: string): Promise<string> {
  const img = await loadImage(src, '원본 이미지를 불러오지 못했습니다');
  const { naturalWidth: w, naturalHeight: h } = img;
  if (!w || !h) throw new Error('원본 이미지의 크기가 비어 있습니다');
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('캔버스를 사용할 수 없습니다');
  ctx.drawImage(img, 0, 0);
  const dataUrl = canvas.toDataURL('image/png');
  // 캔버스 한도 초과 등으로 실패하면 예외 없이 'data:,' 가 온다 — 빈 그림으로 내보내지 않는다
  if (!dataUrl.startsWith('data:image/png;base64,')) throw new Error('원본 이미지 변환 실패');
  return dataUrl;
}

/**
 * blob: 이미지 URL 을 data: URL 로 바꾼다(SVG 를 <img> 로 그릴 때 하위 리소스 로드가 막히므로).
 * 운영 CSP connect-src 가 fetch(blob:) 를 막으므로, 허용된 img-src 경로(<img> → 캔버스)로만 읽는다.
 */
async function inlineImages(svg: string): Promise<string> {
  const hrefs = [...new Set([...svg.matchAll(/href="(blob:[^"]+)"/g)].map((m) => m[1]))];
  let out = svg;
  for (const h of hrefs) {
    const dataUrl = await imageToDataUrl(h);
    out = out.split(`href="${h}"`).join(`href="${dataUrl}"`);
  }
  return out;
}

export async function rasterize(svg: string, width: number, height: number, type: 'image/png' | 'image/jpeg'): Promise<Blob> {
  const inlined = await inlineImages(svg);
  const url = URL.createObjectURL(svgBlob(inlined));
  try {
    const img = await loadImage(url, 'SVG 이미지 변환 실패');
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('캔버스를 사용할 수 없습니다');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('이미지 생성 실패'))), type, 0.92),
    );
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** 사진 파일을 게시용 JPG 로 바꾼다. 다시 그리므로 촬영 위치 같은 숨은 정보가 지워지고, 너비는 1440px 이하가 된다 */
export async function toPostJpeg(file: Blob): Promise<Blob> {
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImage(url, '열 수 없는 이미지입니다');
    const k = Math.min(1, 1440 / img.naturalWidth);
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.naturalWidth * k);
    canvas.height = Math.round(img.naturalHeight * k);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('캔버스를 사용할 수 없습니다');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('이미지 변환 실패'))), 'image/jpeg', 0.92));
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function sha256Hex(buf: ArrayBuffer): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** 페이지별 이미지 내려받기. final 이 아니면 "검수용 초안" 띠와 _draft 파일명이 붙는다 */
export async function downloadPages(v: Pick<StudioVersion, 'version_no' | 'body'>, title: string, assets: RenderAssets, final: boolean, kind: 'png' | 'jpg' | 'svg') {
  const { format: { width, height }, pages } = v.body;
  for (let i = 0; i < pages.length; i++) {
    const raw = renderPage(v.body, i, assets).svg;
    const svg = final ? raw : withDraftMark(raw, width, height);
    const name = `${safeName(title)}_v${v.version_no}${pages.length > 1 ? `_${String(i + 1).padStart(2, '0')}` : ''}${final ? '' : '_draft'}`;
    downloadBlob(kind === 'svg' ? svgBlob(svg) : await rasterize(svg, width, height, kind === 'png' ? 'image/png' : 'image/jpeg'), `${name}.${kind}`);
  }
}

/** 파일명에 쓸 수 없는 문자 제거 */
export const safeName = (s: string) => s.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 60) || 'content';
