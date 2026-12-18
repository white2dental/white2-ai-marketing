/** 게시용 패키지: 실패 시 닫힘 */
import { rasterize, safeName, sha256Hex } from './export';
import { renderPage } from './render';
import type { PublishPlan, StudioDetail } from './types';

export type PlanLink = { manifest_id: string; snapshot: Record<string, unknown> | null; assets?: Record<string, string | null>[] | null };
const V1 = 'w2.publish_plan.v1';

export function derive(d: StudioDetail, links: Record<string, PlanLink> | null | undefined, shown?: string | null) {
  const vid = d.content.current_version_id, cur = d.versions.find((x) => x.id === vid), n = cur?.body.pages.length ?? 0;
  const plan = d.publish_plans?.find((p) => p.status === 'draft'), link = plan && links?.[plan.id], s = link?.snapshot;
  const m = d.manifests?.find((x) => x.version_id === vid), p = (s?.schema === V1 ? s : plan) as PublishPlan | undefined;
  const o = p?.page_order, ok = Array.isArray(o) && o.length === n && new Set(o).size === n && o.every((x) => Number.isInteger(x) && x >= 1 && x <= n);
  const order = ok ? o.map((x) => x - 1) : [], base = `${safeName(d.content.title)}_v${cur?.version_no}_${p?.channel}`;
  const reasons = ([
    [!plan, '발행 준비 없음'],
    [d.brief.stage !== 'approved' || !d.publish_check?.ok, '승인·발행 판정 미통과'],
    [!m || m.revoked_at || !cur?.locked_at || cur.has_mock, '유효한 승인본 아님'],
    [!n || !ok || Number(m?.page_count) !== n, '게시 순서 오류'],
    [plan && !s, '발행 준비 연결 확인 불가'],
    [shown !== undefined && shown !== vid, '화면과 다른 현 버전(새로고침 필요)'],
    [s && (s.schema !== V1 || link?.manifest_id !== m?.id || s.manifest_id !== m?.id || s.version_id !== vid || s.manifest_sha256 !== m?.manifest_sha256), '현 승인본이 아닌 발행 준비'],
  ] as const).filter(([x]) => x).map(([, t]): string => t);
  const text = p ? [p.caption, [p.cta, p.link_url].filter(Boolean).join('\n'), (p.hashtags ?? []).map((t) => (t[0] === '#' ? t : `#${t}`)).join(' ')].filter(Boolean).join('\n\n') : '';
  return { key: JSON.stringify([vid, m, plan, link]), cur, link, p, order, base, reasons, text, files: [...order.map((x, k) => `${base}_${String(k + 1).padStart(2, '0')}_p${x + 1}.png`), `${base}_post.txt`] };
}

/** 새로 받은 원본을 승인 매니페스트 SHA-256 과 대조, 그 바이트로만 PNG(원본을 빼면 달라야 함) → ZIP */
export async function packageZip(x: ReturnType<typeof derive>, get: (path: string) => Promise<Blob>) {
  const doc = x.cur!.body, urls: Record<string, string> = {};
  for (const id of new Set([...doc.pages.flatMap((p) => [p.background?.asset_id, p.photo?.asset_id]), doc.brand.logo_asset_id])) {
    const f = x.link?.assets?.find((a) => a.asset_id === id);
    if (!id) continue;
    if (!f?.storage_path || !f.sha256 || f.sha256_source !== 'server_verified') throw new Error('승인 지문 없음');
    const buf = await (await get(f.storage_path)).arrayBuffer();
    if ((await sha256Hex(buf)) !== f.sha256) throw new Error('원본이 승인본과 다름(SHA-256 불일치)');
    urls[id] = `data:${f.mime_type};base64,${btoa(Array.from(new Uint8Array(buf), (c) => String.fromCharCode(c)).join(''))}`;
  }
  const assets = { url: (id: string) => urls[id] ?? 'x:', isMock: () => false };
  const png = async (s: string) => new Uint8Array(await (await rasterize(s, doc.format.width, doc.format.height, 'image/png')).arrayBuffer());
  const out = [];
  for (const p of x.order) {
    const svg = renderPage(doc, p, assets).svg;
    const data = await png(svg);
    for (const im of svg.match(/<image [^>]*\/>/g) ?? []) if (String(await png(svg.replace(im, ''))) === String(data)) throw new Error(`${p + 1}쪽 원본이 PNG 에 반영되지 않음`);
    out.push(data);
  }
  const { p: q, files } = x, enc = new TextEncoder();
  out.push(enc.encode([`[최종본] 승인된 현 버전 · ${q!.channel} · 계정 ${q!.account_ref ?? '-'} · 예정 ${q!.scheduled_at ?? '-'}`, ...files.slice(0, -1).map((f, i) => `${i + 1}. ${f}`), '', x.text].join('\n')));
  const h = (...f: number[]) => { // 16비트 LE 필드열(32비트 값은 w 로 분할)
    const v = new DataView(new ArrayBuffer(f.length * 2));
    f.forEach((x, i) => v.setUint16(i * 2, x, true));
    return new Uint8Array(v.buffer);
  }, w = (x: number) => [x & 0xffff, x >>> 16];
  const T = Array.from({ length: 256 }, (_, n) => [...Array(8)].reduce((c) => (c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1), n) >>> 0);
  const loc: Uint8Array[] = [], dir: Uint8Array[] = [];
  let off = 0;
  out.forEach((data, i) => { // 무압축·UTF-8 이름
    const n = enc.encode(files[i]), c = [20, 0x800, 0, 0, 0x21, ...w(~data.reduce((c, b) => T[(c ^ b) & 255] ^ (c >>> 8), ~0) >>> 0), ...w(data.length), ...w(data.length), n.length, 0];
    loc.push(h(0x4b50, 0x403, ...c), n, data);
    dir.push(h(0x4b50, 0x201, 20, ...c, 0, 0, 0, 0, 0, ...w(off)), n);
    off += 30 + n.length + data.length;
  });
  const ds = dir.reduce((a, b) => a + b.length, 0);
  return new Blob([...loc, ...dir, h(0x4b50, 0x605, 0, 0, out.length, out.length, ...w(ds), ...w(off), 0)] as BlobPart[], { type: 'application/zip' });
}
