/** 게시용 패키지: 발행 준비 스냅샷 값만 사용, 실패 시 닫힘 */
import { rasterize, sha256Hex } from './export';
import { renderPage, type RenderAssets } from './render';
import type { LayoutDoc, PublishPlan, StudioDetail } from './types';

type Fp = Record<'asset_id' | 'storage_path' | 'sha256' | 'sha256_source' | 'mime_type', string | null>;
export type PlanLink = { manifest_id: string; snapshot: Record<string, unknown> | null; assets?: Fp[] | null };
const KEYS = ['channel', 'account_ref', 'caption', 'hashtags', 'link_url', 'cta', 'page_order', 'scheduled_at'] as const;
export type PostData = Pick<PublishPlan, (typeof KEYS)[number]>;

export const postData = (plan: PublishPlan, l?: PlanLink | null): PostData =>
  l?.snapshot?.schema === 'w2.publish_plan.v1' ? (Object.fromEntries(KEYS.map((k) => [k, l.snapshot![k] ?? null])) as PostData) : plan;

export const orderedPages = (o: unknown, n: number): number[] | null =>
  Array.isArray(o) && o.length === n && new Set(o).size === n && o.every((p) => Number.isInteger(p) && p >= 1 && p <= n) ? o.map((p) => p - 1) : null;

export function packageGate(d: StudioDetail, plan: PublishPlan, l: PlanLink | null | undefined) {
  const vid = d.content.current_version_id, v = d.versions.find((x) => x.id === vid), n = v?.body.pages.length;
  const m = d.manifests?.find((x) => x.version_id === vid), s = l?.snapshot;
  const reasons = ([
    [d.brief.stage !== 'approved' || !d.publish_check?.ok, '승인·발행 판정 미통과'],
    [!m || m.revoked_at || !v?.locked_at || v.has_mock, '유효한 승인본 아님'],
    [!n || !orderedPages(postData(plan, l).page_order, n) || Number(m?.page_count) !== n, '게시 순서 오류'],
    [plan.status !== 'draft', '취소된 발행 준비'],
    [!s, '발행 준비 연결 확인 불가'],
    [s && (s.schema !== 'w2.publish_plan.v1' || l?.manifest_id !== m?.id || s.manifest_id !== m?.id || s.version_id !== vid || s.manifest_sha256 !== m?.manifest_sha256), '현 승인본이 아닌 발행 준비'],
  ] as const).filter(([x]) => x).map(([, t]) => t as string);
  return { final: !reasons.length, reasons };
}

export const requiredAssetIds = (doc: LayoutDoc) =>
  [...new Set([...doc.pages.flatMap((p) => [p.background?.asset_id, p.photo?.asset_id]), doc.brand.logo_asset_id].filter((x): x is string => !!x))];

export const postText = (p: PostData) =>
  [p.caption, [p.cta, p.link_url].filter(Boolean).join('\n'), (p.hashtags ?? []).map((t) => (t[0] === '#' ? t : `#${t}`)).join(' ')].filter(Boolean).join('\n\n');

export function packageNote(d: StudioDetail, p: PostData, files: string[]) {
  return ['[최종본] 승인된 현 버전 — 수동 게시용',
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
  const loc: Uint8Array[] = [], dir: Uint8Array[] = [];
  let off = 0, ds = 0;
  for (const { name, data } of files) {
    const n = new TextEncoder().encode(name), c = [[4, 0x08000014], [4, 0], [2, 0x21], [4, crc32(data)], [4, data.length], [4, data.length], [4, n.length]];
    dir.push(le([[4, 0x02014b50], [2, 20], ...c, [4, 0], [2, 0], [4, 0], [4, off]]), n);
    loc.push(le([[4, 0x04034b50], ...c]), n, data);
    off += 30 + n.length + data.length;
    ds += 46 + n.length;
  }
  return new Blob([...loc, ...dir, le([[4, 0x06054b50], [4, 0], [2, files.length], [2, files.length], [4, ds], [4, off], [2, 0]])] as BlobPart[], { type: 'application/zip' });
}

/** 저장소 바이트를 새로 받아 승인 매니페스트의 서버 검증 SHA-256 과 대조 → 그 바이트(data:)만 렌더에 사용 */
export async function verifiedAssets(doc: LayoutDoc, fps: Fp[] | null | undefined, get: (path: string) => Promise<Blob>): Promise<RenderAssets> {
  const urls: Record<string, string> = {};
  for (const id of requiredAssetIds(doc)) {
    const f = fps?.find((x) => x.asset_id === id);
    if (!f?.storage_path || !f.sha256 || f.sha256_source !== 'server_verified') throw new Error('승인 지문 없음');
    const buf = await (await get(f.storage_path)).arrayBuffer();
    if ((await sha256Hex(buf)) !== f.sha256) throw new Error('원본이 승인본과 다름(SHA-256 불일치)');
    urls[id] = `data:${f.mime_type};base64,${btoa(Array.from(new Uint8Array(buf), (c) => String.fromCharCode(c)).join(''))}`;
  }
  return { url: (id) => urls[id] ?? null, isMock: () => false };
}

/** 검증된 data: 원본으로 rasterize, 원본 뺀 PNG 와 달라야 통과 */
export async function buildPackageZip(doc: LayoutDoc, order: number[], names: string[], note: { name: string; text: string }, assets: RenderAssets) {
  const { width: W, height: H } = doc.format;
  const png = async (s: string) => new Uint8Array(await (await rasterize(s, W, H, 'image/png')).arrayBuffer());
  const files = [];
  for (const [k, p] of order.entries()) {
    const svg = renderPage(doc, p, assets).svg;
    if (svg.includes('이미지 불러오는 중') || /<image href="(?!data:)/.test(svg)) throw new Error(`${p + 1}쪽 검증된 원본 없음`);
    const data = await png(svg);
    for (const im of svg.match(/<image [^>]*\/>/g) ?? []) {
      if (String(await png(svg.replace(im, ''))) === String(data)) throw new Error(`${p + 1}쪽 원본이 PNG 에 반영되지 않음`);
    }
    files.push({ name: names[k], data });
  }
  return zipStore([...files, { name: note.name, data: new TextEncoder().encode(note.text) }]);
}
