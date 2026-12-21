/** studio-asset-ingest 비환자 PNG 허용 목록: 서버 생성 합성 단색 PNG(stored deflate, 결정적). 추가는 관리자 승인 후 코드로만 */
import { createHash } from 'node:crypto';
import * as zlib from 'node:zlib';

type Spec = { width: number; height: number; rgb: number[]; sha256: string };
export const APPROVED_FIXTURES: Readonly<Record<string, Spec>> = Object.freeze({
  'w2-synthetic-gray-8x8': { width: 8, height: 8, rgb: [90, 90, 90],
    sha256: 'da8c6a6c73ec7901ba90ec48adf2bf1ea6a8e2f9bd0751620240df2b41749ae9' },
});

const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
const chunk = (t: string, d: Buffer) => { const td = Buffer.concat([Buffer.from(t), d]); return Buffer.concat([u32(d.length), td, u32(zlib.crc32(td))]); };

/** 단색 RGB PNG(stored 블록 1개) */
export function buildFixturePng(s: Pick<Spec, 'width' | 'height' | 'rgb'>): Uint8Array {
  const row = Buffer.from([0, ...Array.from({ length: s.width }, () => s.rgb).flat()]);
  const raw = Buffer.concat(Array.from({ length: s.height }, () => row)), ihdr = Buffer.alloc(13), h = Buffer.from([1, 0, 0, 0, 0]);
  if (raw.length > 65535) throw new Error('fixture too large');
  ihdr.writeUInt32BE(s.width, 0); ihdr.writeUInt32BE(s.height, 4); ihdr[8] = 8; ihdr[9] = 2;
  h.writeUInt16LE(raw.length, 1); h.writeUInt16LE(~raw.length & 0xffff, 3);
  let a = 1, b = 0;
  for (const x of raw) { a = (a + x) % 65521; b = (b + a) % 65521; }
  const idat = Buffer.concat([Buffer.from([0x78, 0x01]), h, raw, u32((b << 16) | a)]);
  return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]));
}

export type ApprovedFixture = { id: string; sha256: string; bytes: Uint8Array };

/** id·SHA 로 승인 fixture 를 서버 생성. 없거나 고정 SHA 와 다르면 null */
export function approvedFixture(by: { id?: unknown; sha256?: string }): ApprovedFixture | null {
  const id = by.id !== undefined ? by.id : Object.keys(APPROVED_FIXTURES).find((k) => APPROVED_FIXTURES[k].sha256 === by.sha256);
  if (typeof id !== 'string' || !Object.hasOwn(APPROVED_FIXTURES, id)) return null;
  const bytes = buildFixturePng(APPROVED_FIXTURES[id]), sha256 = createHash('sha256').update(bytes).digest('hex');
  return sha256 === APPROVED_FIXTURES[id].sha256 ? { id, sha256, bytes } : null;
}
