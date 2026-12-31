/** 업로드 파일의 실제 바이트에서 형식·크기·길이를 읽는다. 브라우저가 알려준 값은 쓰지 않는다 */
export type MediaInfo = { width: number; height: number; duration_ms?: number; codec?: string };
export type MediaResult = MediaInfo | { error: string };

const text4 = (b: Uint8Array, i: number) => String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);

export function readMedia(b: Uint8Array, mime: string): MediaResult {
  try {
    return mime === 'image/jpeg' ? readJpeg(b) : mime === 'video/mp4' ? readMp4(b) : { error: 'TYPE' };
  } catch {
    // DataView 범위를 벗어나면 잘린 파일이다
    return { error: 'BROKEN' };
  }
}

function readJpeg(b: Uint8Array): MediaResult {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff) return { error: 'TYPE' };
  // 끝 표식이 없으면 중간에 잘린 파일
  if (b[b.length - 2] !== 0xff || b[b.length - 1] !== 0xd9) return { error: 'BROKEN' };
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (let i = 2; i < b.length - 9;) {
    if (b[i] !== 0xff) return { error: 'BROKEN' };
    const mark = b[i + 1];
    if (mark === 0xff) { i++; continue; }
    // SOF0~SOF15 가운데 표(C4)·예약(C8)·산술표(CC) 제외
    if (mark >= 0xc0 && mark <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(mark)) {
      const height = v.getUint16(i + 5), width = v.getUint16(i + 7);
      return width && height ? { width, height } : { error: 'SIZE' };
    }
    if (mark === 0xda) break;
    i += 2 + v.getUint16(i + 2);
  }
  return { error: 'BROKEN' };
}

/** MP4 에 소리가 들어 있는지. readMedia 로 확인된 파일에만 쓴다 */
export function hasSound(b: Uint8Array): boolean {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const inside = (p: Box, type: string) => boxes(b, v, p.start, p.end).filter((x) => x.type === type);
  return boxes(b, v, 0, b.length).filter((x) => x.type === 'moov').flatMap((m) => inside(m, 'trak')).flatMap((t) => inside(t, 'mdia')).flatMap((m) => inside(m, 'hdlr'))
    .some((h) => text4(b, h.start + 8) === 'soun');
}

type Box = { type: string; start: number; end: number };
function boxes(b: Uint8Array, v: DataView, start: number, end: number): Box[] {
  const out: Box[] = [];
  for (let i = start; i + 8 <= end;) {
    let size = v.getUint32(i), head = 8;
    if (size === 1) { size = Number(v.getBigUint64(i + 8)); head = 16; } else if (size === 0) size = end - i;
    if (size < head || i + size > end) throw new Error('box');
    out.push({ type: text4(b, i + 4), start: i + head, end: i + size });
    i += size;
  }
  return out;
}

function readMp4(b: Uint8Array): MediaResult {
  if (b.length < 16 || text4(b, 4) !== 'ftyp') return { error: 'TYPE' };
  if (text4(b, 8) === 'qt  ') return { error: 'QUICKTIME' };
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const sub = (p: Box, type: string) => boxes(b, v, p.start, p.end).filter((x) => x.type === type);
  const top = boxes(b, v, 0, b.length);
  const moov = top.find((x) => x.type === 'moov');
  if (!moov || !top.some((x) => x.type === 'mdat')) return { error: 'BROKEN' };
  const mvhd = sub(moov, 'mvhd')[0];
  const long = b[mvhd.start] === 1;
  const scale = v.getUint32(mvhd.start + (long ? 20 : 12));
  const units = long ? Number(v.getBigUint64(mvhd.start + 24)) : v.getUint32(mvhd.start + 16);
  const duration_ms = scale ? Math.round((units / scale) * 1000) : 0;
  if (!duration_ms) return { error: 'DURATION' };
  for (const trak of sub(moov, 'trak')) {
    const mdia = sub(trak, 'mdia')[0];
    if (text4(b, sub(mdia, 'hdlr')[0].start + 8) !== 'vide') continue;
    const stsd = sub(sub(sub(mdia, 'minf')[0], 'stbl')[0], 'stsd')[0];
    const codec = text4(b, stsd.start + 12);
    const tkhd = sub(trak, 'tkhd')[0];
    const m = tkhd.start + (b[tkhd.start] === 1 ? 52 : 40);
    const w = v.getUint32(m + 36) >>> 16, h = v.getUint32(m + 40) >>> 16;
    if (!w || !h) return { error: 'SIZE' };
    // 휴대폰 세로 영상은 가로로 저장하고 90도 회전 표시를 붙인다
    const turned = v.getInt32(m) === 0 && v.getInt32(m + 4) !== 0;
    return { width: turned ? h : w, height: turned ? w : h, duration_ms, codec };
  }
  return { error: 'NO_VIDEO' };
}
