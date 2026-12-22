/**
 * 내보내기 CSP 회귀 — 운영 CSP 의 connect-src 는 fetch(blob:) 를 막고 img-src 는 blob:/data: 를 허용한다.
 * 실제 rasterize 를 호출하고, node 에 없는 브라우저 객체(Image·canvas·blob URL)만 모의한다.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rasterize } from '../src/lib/studio/export';

const A = 'blob:https://example.test/a';
const B = 'blob:https://example.test/b';
const PNG_DATA = 'data:image/png;base64,';
const svg = (...hrefs: string[]) => `<svg xmlns="http://www.w3.org/2000/svg">${hrefs.map((h) => `<image href="${h}"/>`).join('')}</svg>`;

type Size = [number, number];
let sources: Map<string, Size>; // 불러올 수 있는 원본 이미지
let svgUrls: Map<string, Blob>; // rasterize 가 만든 SVG blob URL
let revoked: string[];
let loaded: string[];
let drawnSvg: string[]; // 최종 캔버스에 그린 SVG 원문
let outputs: { width: number; height: number; type: string; quality?: number }[];
let fail: { svg?: boolean; sourceCtx?: boolean; outputCtx?: boolean; dataUrl?: boolean; toBlob?: boolean };
const fetchSpy = vi.fn(() => Promise.reject(new TypeError('CSP connect-src')));

class FakeImage {
  decoding = '';
  naturalWidth = 0;
  naturalHeight = 0;
  svgText = '';
  url = '';
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  set src(url: string) {
    this.url = url;
    loaded.push(url);
    void this.load(url);
  }
  private async load(url: string) {
    const blob = svgUrls.get(url);
    const size = sources.get(url);
    if (blob) this.svgText = await blob.text();
    else await Promise.resolve();
    if (blob ? fail.svg : !size) return this.onerror?.();
    [this.naturalWidth, this.naturalHeight] = size ?? [100, 100];
    this.onload?.();
  }
}

class FakeCanvas {
  width = 0;
  height = 0;
  private drawn: FakeImage | null = null;
  getContext() {
    // 원본 변환용 캔버스는 SVG blob URL 이 만들어지기 전에만 쓰인다
    if (svgUrls.size ? fail.outputCtx : fail.sourceCtx) return null;
    return {
      fillStyle: '',
      fillRect: () => undefined,
      drawImage: (img: FakeImage) => {
        this.drawn = img;
        if (img.svgText) drawnSvg.push(img.svgText);
      },
    };
  }
  toDataURL() {
    return fail.dataUrl ? 'data:,' : PNG_DATA + btoa(`${this.drawn?.url}|${this.width}x${this.height}`);
  }
  toBlob(cb: (b: Blob | null) => void, type: string, quality?: number) {
    outputs.push({ width: this.width, height: this.height, type, quality });
    cb(fail.toBlob ? null : new Blob(['out'], { type }));
  }
}

beforeEach(() => {
  sources = new Map<string, Size>([[A, [640, 480]], [B, [30, 20]]]);
  svgUrls = new Map();
  revoked = [];
  loaded = [];
  drawnSvg = [];
  outputs = [];
  fail = {};
  fetchSpy.mockClear();
  vi.stubGlobal('fetch', fetchSpy);
  vi.stubGlobal('Image', FakeImage);
  vi.stubGlobal('document', { createElement: () => new FakeCanvas() });
  vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => {
    const url = `blob:svg-${svgUrls.size}`;
    svgUrls.set(url, b as Blob);
    return url;
  });
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((u) => void revoked.push(u));
});

afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled(); // 성공·실패 모든 경로에서 fetch 0회
  expect(revoked).toEqual([...svgUrls.keys()]); // 만든 URL 은 모두 해제, 호출자의 원본 URL 은 건드리지 않음
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('rasterize: 비공개 이미지 변환', () => {
  it.each(['image/png', 'image/jpeg'] as const)('%s: 원본을 원래 크기의 data: URL 로 넣고 지정 크기로 내보낸다', async (type) => {
    const out = await rasterize(svg(A, B, A), 1080, 1350, type);
    expect(out.type).toBe(type);
    expect(outputs).toEqual([{ width: 1080, height: 1350, type, quality: 0.92 }]);
    const a = PNG_DATA + btoa(`${A}|640x480`);
    const b = PNG_DATA + btoa(`${B}|30x20`);
    expect(drawnSvg).toEqual([svg(a, b, a)]);
    expect(loaded).toEqual([A, B, 'blob:svg-0']); // 같은 원본은 한 번만 읽는다
  });

  it('이미지가 없거나 이미 data: 이면 그대로 변환한다', async () => {
    const s = svg(`${PNG_DATA}AAAA`);
    await rasterize(s, 10, 10, 'image/png');
    expect(drawnSvg).toEqual([s]);
    expect(loaded).toEqual(['blob:svg-0']);
  });
});

describe('rasterize: 실패는 결과 없이 명확한 오류', () => {
  it.each<[string, () => void, string]>([
    ['원본 로드 실패(해제된 URL 등)', () => sources.delete(A), '원본 이미지를 불러오지 못했습니다'],
    ['가로 0', () => sources.set(A, [0, 480]), '원본 이미지의 크기가 비어 있습니다'],
    ['세로 0', () => sources.set(A, [640, 0]), '원본 이미지의 크기가 비어 있습니다'],
    ['원본 캔버스 없음', () => (fail.sourceCtx = true), '캔버스를 사용할 수 없습니다'],
    ['원본 캔버스 변환 실패(data:,)', () => (fail.dataUrl = true), '원본 이미지 변환 실패'],
    ['SVG 로드 실패', () => (fail.svg = true), 'SVG 이미지 변환 실패'],
    ['출력 캔버스 없음', () => (fail.outputCtx = true), '캔버스를 사용할 수 없습니다'],
    ['출력 생성 실패', () => (fail.toBlob = true), '이미지 생성 실패'],
  ])('%s', async (_name, arrange, message) => {
    arrange();
    await expect(rasterize(svg(A), 100, 100, 'image/png')).rejects.toThrow(message);
  });
});
