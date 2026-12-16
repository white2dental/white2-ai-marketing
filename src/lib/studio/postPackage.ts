/** 게시용 패키지(수동 게시): 발행 준비 스냅샷 값만 사용, 최종본 판정은 실패 시 닫힘 */
import { renderPage, withDraftMark, type RenderAssets } from './render';
import type { LayoutDoc, PublishPlan, StudioDetail } from './types';

export type PlanLink = { manifest_id: string; snapshot: Record<string, unknown> | null };
const KEYS = ['channel', 'account_ref', 'caption', 'hashtags', 'link_url', 'cta', 'page_order', 'scheduled_at'] as const;
export type PostData = Pick<PublishPlan, (typeof KEYS)[number]>;

export const postData = (plan: PublishPlan, l?: PlanLink | null): PostData =>
  l?.snapshot?.schema === 'w2.publish_plan.v1' ? (Object.fromEntries(KEYS.map((k) => [k, l.snapshot![k] ?? null])) as PostData) : plan;

// 1..n 순열이 아니면 null(대체 없음)
export const orderedPages = (o: unknown, n: number): number[] | null =>
  Array.isArray(o) && o.length === n && new Set(o).size === n && o.every((p) => Number.isInteger(p) && p >= 1 && p <= n) ? o.map((p) => p - 1) : null;

export function packageGate(d: StudioDetail, plan: PublishPlan, l: PlanLink | null | undefined, embedded: boolean) {
  const r: string[] = [];
  const vid = d.content.current_version_id;
  const v = d.versions.find((x) => x.id === vid);
  const m = d.manifests?.find((x) => x.version_id === vid);
  const s = l?.snapshot;
  if (d.brief.stage !== 'approved' || !d.publish_check?.ok) r.push('승인·발행 판정 미통과');
  if (!m || m.revoked_at || !v?.locked_at || v.has_mock) r.push('유효한 승인본 아님');
  if (!v || !orderedPages(postData(plan, l).page_order, v.body.pages.length) || Number(m?.page_count) !== v.body.pages.length) r.push('게시 순서 오류');
  if (plan.status !== 'draft') r.push('취소된 발행 준비');
  if (!s) r.push('발행 준비 연결 확인 불가');
  else if (s.schema !== 'w2.publish_plan.v1' || l?.manifest_id !== m?.id || s.manifest_id !== m?.id || s.version_id !== vid || s.manifest_sha256 !== m?.manifest_sha256) {
    r.push('현 승인본이 아닌 발행 준비');
  }
  if (!embedded) r.push('원본 이미지 내장 실패');
  return { final: r.length === 0, reasons: r };
}

export const requiredAssetIds = (doc: LayoutDoc) =>
  [...new Set([...doc.pages.flatMap((p) => [p.background?.asset_id, p.photo?.asset_id]), doc.brand.logo_asset_id].filter((x): x is string => !!x))];

export const postText = (p: PostData) =>
  [p.caption, [p.cta, p.link_url].filter(Boolean).join('\n'), (p.hashtags ?? []).map((t) => (t[0] === '#' ? t : `#${t}`)).join(' ')].filter(Boolean).join('\n\n');

export const packageFileName = (base: string, pos: number, page: number, final: boolean) =>
  `${base}_${String(pos + 1).padStart(2, '0')}_p${page + 1}${final ? '' : '_draft'}.png`;

export function packageNote(d: StudioDetail, p: PostData, g: { final: boolean; reasons: string[] }, files: string[]) {
  return [g.final ? '[최종본] 승인된 현 버전 — 수동 게시용' : `[내부 초안 — 외부 게시 금지] ${g.reasons.join(', ')}`,
    `${d.content.title} · 채널 ${p.channel} · 계정(표시용) ${p.account_ref ?? '-'} · 예정 ${p.scheduled_at ?? '-'}`,
    '이미지 업로드 순서:', ...files.map((f, i) => `${i + 1}. ${f}`), '--- 게시 텍스트 ---', postText(p)].join('\n');
}

// 무압축 ZIP(순서 유지)
const CRC = Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
const crc32 = (b: Uint8Array) => ~b.reduce((c, x) => CRC[(c ^ x) & 255] ^ (c >>> 8), ~0) >>> 0;
const le = (f: number[][]) => {
  const v = new DataView(new ArrayBuffer(f.reduce((a, [s]) => a + s, 0)));
  f.reduce((p, [s, x]) => (s === 2 ? v.setUint16(p, x, true) : v.setUint32(p, x, true), p + s), 0);
  return new Uint8Array(v.buffer);
};
export function zipStore(files: { name: string; data: Uint8Array }[]): Blob {
  const parts: Uint8Array[] = [];
  const dir: Uint8Array[] = [];
  let off = 0;
  for (const f of files) {
    const name = new TextEncoder().encode(f.name);
    const c = [[2, 20], [2, 0x0800], [2, 0], [2, 0], [2, 0x21], [4, crc32(f.data)], [4, f.data.length], [4, f.data.length], [2, name.length], [2, 0]];
    dir.push(le([[4, 0x02014b50], [2, 20], ...c, [2, 0], [2, 0], [2, 0], [4, 0], [4, off]]), name);
    parts.push(le([[4, 0x04034b50], ...c]), name, f.data);
    off += 30 + name.length + f.data.length;
  }
  const size = dir.reduce((a, b) => a + b.length, 0);
  const end = le([[4, 0x06054b50], [2, 0], [2, 0], [2, files.length], [2, files.length], [4, size], [4, off], [2, 0]]);
  return new Blob([...parts, ...dir, end] as BlobPart[], { type: 'application/zip' });
}

// ZIP(브라우저): 원본 바이트를 data: URL 로 렌더에 내장 → ① 원본 단독 SVG 렌더 = 직접 디코딩(깨진 원본은 '깨진 이미지'가 그려짐)
// ② 이미지를 뺀 렌더와 픽셀이 달라야 함. 실패하면 ZIP 없음(허용 외 형식은 자리표시로 차단)

export async function embedAsset(url: string | null): Promise<string> {
  const b = await (await fetch(url ?? 'about:invalid')).blob();
  (await createImageBitmap(b)).close();
  return new Promise((ok, no) => Object.assign(new FileReader(), { onload: (e: ProgressEvent<FileReader>) => ok(String(e.target!.result)), onerror: no }).readAsDataURL(b));
}

async function draw(src: string | ImageBitmap, w: number, h: number) {
  const c = Object.assign(document.createElement('canvas'), { width: w, height: h });
  const x = c.getContext('2d')!;
  let img: CanvasImageSource = src as ImageBitmap;
  if (typeof src === 'string') {
    img = new Image();
    img.src = URL.createObjectURL(new Blob([src], { type: 'image/svg+xml' }));
    await img.decode().finally(() => URL.revokeObjectURL((img as HTMLImageElement).src));
  }
  x.fillStyle = '#fff';
  x.fillRect(0, 0, w, h);
  x.drawImage(img, 0, 0, w, h);
  return { c, px: () => x.getImageData(0, 0, w, h).data };
}
const FAIL = '원본을 PNG 렌더에 사용할 수 없음';

async function probe(u: string) {
  const bmp = await createImageBitmap(await (await fetch(u)).blob()).catch(() => null);
  if (!bmp) throw new Error(FAIL);
  const a = (await draw(bmp, 64, 64)).px();
  const b = (await draw(`<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><image href="${u}" width="64" height="64" preserveAspectRatio="none"/></svg>`, 64, 64)).px();
  if (a.reduce((t, v, i) => t + Math.abs(v - b[i]), 0) / a.length > 8) throw new Error(FAIL);
}

export async function buildPackageZip(doc: LayoutDoc, order: number[], names: string[], note: { name: string; text: string },
  emb: Record<string, string>, isMock: RenderAssets['isMock'], draft: boolean): Promise<Blob> {
  for (const u of Object.values(emb)) await probe(u);
  const { width: W, height: H } = doc.format;
  const mark = (s: string) => (draft ? withDraftMark(s, W, H) : s);
  const files = [];
  for (const [k, p] of order.entries()) {
    const svg = renderPage(doc, p, { url: (id) => emb[id] ?? null, isMock }).svg;
    if (svg.includes('이미지 불러오는 중')) throw new Error(`${p + 1}쪽 원본 이미지 없음`);
    const pg = await draw(mark(svg), W, H);
    const a = pg.px();
    for (const im of svg.match(/<image [^>]*\/>/g) ?? []) {
      const b = (await draw(mark(svg.replace(im, '')), W, H)).px();
      if (a.every((v, i) => v === b[i])) throw new Error(`${p + 1}쪽 원본이 PNG 에 반영되지 않음`);
    }
    const png = await new Promise<Blob | null>((r) => pg.c.toBlob(r, 'image/png'));
    files.push({ name: names[k], data: new Uint8Array(await png!.arrayBuffer()) });
  }
  return zipStore([...files, { name: note.name, data: new TextEncoder().encode(note.text) }]);
}
