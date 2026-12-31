/** 검증된 PNG 원본 → 게시용 JPEG. 매체(Instagram)와 발행 꾸러미가 JPEG 만 받는다. 같은 원본이면 항상 같은 바이트가 나온다 */
import { inflateSync } from 'node:zlib';
import jpeg from 'jpeg-js';

const QUALITY = 92;

/** inspectPng 를 통과한 8비트 RGB·RGBA(인터레이스 없음)만. 그 밖의 형식은 null */
export function pngToJpeg(b: Uint8Array): Uint8Array | null {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const w = v.getUint32(16), h = v.getUint32(20), ch = b[25] === 2 ? 3 : b[25] === 6 ? 4 : 0;
  if (b[24] !== 8 || !ch || b[28] !== 0) return null;
  const parts: Uint8Array[] = [];
  for (let o = 8; o < b.length;) {
    const len = v.getUint32(o);
    if (String.fromCharCode(...b.subarray(o + 4, o + 8)) === 'IDAT') parts.push(b.subarray(o + 8, o + 8 + len));
    o += 12 + len;
  }
  const n = w * ch, raw = inflateSync(Buffer.concat(parts)), out = Buffer.alloc(w * h * 4);
  let up: Uint8Array = new Uint8Array(n);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (n + 1)], cur = raw.subarray(y * (n + 1) + 1, (y + 1) * (n + 1));
    for (let i = 0; f && i < n; i++) {
      const l = i >= ch ? cur[i - ch] : 0, u = up[i], c = i >= ch ? up[i - ch] : 0;
      const pl = Math.abs(u - c), pu = Math.abs(l - c), pc = Math.abs(l + u - 2 * c);
      cur[i] += f === 1 ? l : f === 2 ? u : f === 3 ? (l + u) >> 1 : pl <= pu && pl <= pc ? l : pu <= pc ? u : c;
    }
    for (let x = 0; x < w; x++) {
      const s = x * ch, d = (y * w + x) * 4, a = ch === 4 ? cur[s + 3] : 255;
      // 투명한 곳은 흰 바탕으로
      for (let k = 0; k < 3; k++) out[d + k] = Math.round((cur[s + k] * a + 255 * (255 - a)) / 255);
      out[d + 3] = 255;
    }
    up = cur;
  }
  return new Uint8Array(jpeg.encode({ data: out, width: w, height: h }, QUALITY).data);
}
