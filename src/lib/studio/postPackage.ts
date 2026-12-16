/** 게시용 패키지(수동 게시): 현 버전 이미지(발행 준비 순서) + 게시 텍스트. 최종본 판정은 실패 시 닫힘 */
import { CHANNEL_LABELS } from './formats';
import type { LayoutDoc, PublishPlan, StudioDetail } from './types';

export interface PackageGate {
  final: boolean;
  reasons: string[];
}

export interface PlanLink {
  manifest_id: string;
  snapshot: Record<string, unknown> | null;
}

/** 발행 준비 순서(1부터) → 페이지 인덱스. 1..n 순열이 아니면 null(대체 없음) */
export function orderedPages(order: number[], n: number): number[] | null {
  if (n < 1 || order.length !== n || new Set(order).size !== n) return null;
  if (order.some((p) => !Number.isInteger(p) || p < 1 || p > n)) return null;
  return order.map((p) => p - 1);
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** 최종본: 승인·발행 판정·현 버전 매니페스트·잠금·모의 없음 + 발행 준비가 현 승인본 스냅샷 · 순서 유효 · 원본 로드 */
export function packageGate(d: StudioDetail, plan: PublishPlan, link: PlanLink | null | undefined, assetsLoaded: boolean): PackageGate {
  const r: string[] = [];
  const vid = d.content.current_version_id;
  const v = d.versions.find((x) => x.id === vid) ?? null;
  const m = (d.manifests ?? []).find((x) => x.version_id === vid) ?? null;
  if (d.brief.stage !== 'approved') r.push('승인 단계 아님');
  if (!d.publish_check?.ok) r.push('발행 가능 판정 미통과');
  if (!m || m.revoked_at) r.push('유효한 승인 매니페스트 없음');
  if (!v) r.push('현재 버전 없음');
  else {
    if (!v.locked_at) r.push('현재 버전 미잠금');
    if (v.has_mock) r.push('모의 자산 포함');
    if (!orderedPages(plan.page_order, v.body.pages.length)) r.push('게시 순서 오류');
    if (m && Number(m.page_count) !== v.body.pages.length) r.push('매니페스트 페이지 수 불일치');
  }
  if (plan.status !== 'draft') r.push('취소된 발행 준비');
  const s = link?.snapshot;
  if (!link || !s) r.push('발행 준비 연결 확인 불가');
  else if (!m || link.manifest_id !== m.id || s.manifest_id !== m.id || s.version_id !== vid || s.manifest_sha256 !== m.manifest_sha256) {
    r.push('현 승인본이 아닌 발행 준비');
  } else if (
    s.schema !== 'w2.publish_plan.v1' ||
    (['channel', 'caption', 'cta', 'link_url', 'hashtags', 'page_order'] as const).some((k) => !same(s[k], plan[k]))
  ) {
    r.push('발행 준비 스냅샷 불일치');
  }
  if (!assetsLoaded) r.push('원본 이미지 로드 미확인');
  return { final: r.length === 0, reasons: r };
}

export function requiredAssetIds(doc: LayoutDoc): string[] {
  const ids = doc.pages.flatMap((p) => [p.background?.asset_id, p.photo?.asset_id]);
  return [...new Set([...ids, doc.brand.logo_asset_id].filter((x): x is string => !!x))];
}

export const hasPlaceholder = (svg: string) => svg.includes('이미지 불러오는 중');

/** 문구 → 행동 유도·링크 → 해시태그 */
export function postText(p: Pick<PublishPlan, 'caption' | 'cta' | 'link_url' | 'hashtags'>): string {
  const blocks = [p.caption.trim(), [p.cta?.trim(), p.link_url?.trim()].filter(Boolean).join('\n'), p.hashtags.map((t) => (t.startsWith('#') ? t : `#${t}`)).join(' ')];
  return blocks.filter(Boolean).join('\n\n');
}

/** 게시 순서 번호가 앞 → 이름순 = 업로드 순서 */
export function packageFileName(base: string, position: number, pageIndex: number, final: boolean): string {
  return `${base}_${String(position + 1).padStart(2, '0')}_p${pageIndex + 1}${final ? '' : '_draft'}.png`;
}

export function packageNote(d: StudioDetail, p: PublishPlan, gate: PackageGate, files: string[]): string {
  const v = d.versions.find((x) => x.id === d.content.current_version_id);
  const m = (d.manifests ?? []).find((x) => x.version_id === d.content.current_version_id);
  const head = gate.final ? '[최종본] 승인된 현 버전 — 수동 게시용' : `[내부 초안 — 외부 게시 금지] 사유: ${gate.reasons.join(', ')}`;
  return [head, `제목: ${d.content.title} · v${v?.version_no ?? '?'} · 매니페스트 ${m?.manifest_sha256 ?? '없음'}`,
    `채널: ${CHANNEL_LABELS[p.channel]} · 계정(표시용) ${p.account_ref ?? '-'} · 예정 ${p.scheduled_at ?? '-'} · 스냅샷 ${p.snapshot_sha256}`,
    '', '이미지 업로드 순서:', ...files.map((f, i) => `${i + 1}. ${f}`), '', '--- 게시 텍스트 ---', postText(p), ''].join('\n');
}

// ---- 단일 내려받기용 무압축 ZIP(의존성 없음) ----
const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
export function crc32(b: Uint8Array): number {
  let c = ~0;
  for (const x of b) c = CRC[(c ^ x) & 255] ^ (c >>> 8);
  return ~c >>> 0;
}
const le = (f: number[][]) => {
  const v = new DataView(new ArrayBuffer(f.reduce((a, [s]) => a + s, 0)));
  let p = 0;
  for (const [s, x] of f) {
    if (s === 2) v.setUint16(p, x, true);
    else v.setUint32(p, x, true);
    p += s;
  }
  return new Uint8Array(v.buffer);
};

/** 순서 유지 store ZIP(UTF-8 파일명) */
export function zipStore(files: { name: string; data: Uint8Array }[]): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const dir: Uint8Array[] = [];
  let off = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    const common = [[2, 20], [2, 0x0800], [2, 0], [2, 0], [2, 0x21], [4, crc32(f.data)], [4, f.data.length], [4, f.data.length], [2, name.length], [2, 0]];
    const local = le([[4, 0x04034b50], ...common]);
    dir.push(le([[4, 0x02014b50], [2, 20], ...common, [2, 0], [2, 0], [2, 0], [4, 0], [4, off]]), name);
    parts.push(local, name, f.data);
    off += local.length + name.length + f.data.length;
  }
  const size = dir.reduce((a, b) => a + b.length, 0);
  const all = [...parts, ...dir, le([[4, 0x06054b50], [2, 0], [2, 0], [2, files.length], [2, files.length], [4, size], [4, off], [2, 0]])];
  const out = new Uint8Array(all.reduce((a, b) => a + b.length, 0));
  let p = 0;
  for (const b of all) {
    out.set(b, p);
    p += b.length;
  }
  return out;
}
