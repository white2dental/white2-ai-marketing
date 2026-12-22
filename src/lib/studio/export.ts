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

export const svgBlob = (svg: string) => new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });

async function loadImage(src: string): Promise<HTMLImageElement> {
  const img = new Image();
  img.decoding = 'async';
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error('이미지를 불러오지 못했습니다'));
    img.src = src;
  });
  return img;
}

/**
 * blob: 이미지 URL 을 data: URL 로 바꾼다(SVG 를 <img> 로 그릴 때 하위 리소스 로드가 막히므로).
 * 운영 CSP connect-src 가 fetch(blob:) 를 막으므로 허용된 img-src 경로(<img> → 캔버스)로 읽는다.
 */
export async function inlineImages(svg: string): Promise<string> {
  const hrefs = [...new Set([...svg.matchAll(/href="(blob:[^"]+)"/g)].map((m) => m[1]))];
  let out = svg;
  for (const h of hrefs) {
    const img = await loadImage(h);
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('캔버스를 사용할 수 없습니다');
    ctx.drawImage(img, 0, 0);
    out = out.split(`href="${h}"`).join(`href="${canvas.toDataURL('image/png')}"`);
  }
  return out;
}

export async function rasterize(svg: string, width: number, height: number, type: 'image/png' | 'image/jpeg'): Promise<Blob> {
  const inlined = await inlineImages(svg);
  const url = URL.createObjectURL(svgBlob(inlined));
  try {
    const img = await loadImage(url);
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

export async function sha256Hex(buf: ArrayBuffer): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** 파일명에 쓸 수 없는 문자 제거 */
export const safeName = (s: string) => s.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 60) || 'content';
