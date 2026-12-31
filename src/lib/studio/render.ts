import type { LayoutDoc, LayoutPage } from './types';

/**
 * 레이아웃 문서 → SVG 문자열. 한글은 AI 이미지에 맡기지 않고 여기서 텍스트로 그린다(정확도·수정·원문 일치).
 *
 * - 모든 사용자 문자열은 escapeXml 로 처리한다(미리보기는 innerHTML 로 그리므로 필수).
 * - 이미지 href 는 호출자가 넘긴 blob:/data: URL 만 허용한다(외부 URL 차단 — CSP 와 같음).
 * - 잠금 자산(로고·의료진·임상 사진)은 잘라내거나 늘리지 않고 원본 비율 그대로(meet) 배치한다.
 * - 모의 자산은 줄무늬 + "MOCK · 실제 산출물 아님" 표시로만 그린다.
 * - 글자 폭은 근사치(한글 1em, 영문·숫자 약 0.56em). 실제 글꼴 메트릭과 차이가 있을 수 있어 여유를 둔다.
 */
export const FONT_STACK = "Pretendard, 'Noto Sans KR', 'Apple SD Gothic Neo', 'Malgun Gothic', sans-serif";

export interface RenderAssets {
  /** 자산 id → blob:/data: URL. 없으면 자리표시 */
  url: (assetId: string) => string | null;
  isMock: (assetId: string) => boolean;
}

const NO_ASSETS: RenderAssets = { url: () => null, isMock: () => false };

export function escapeXml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

const SAFE_HREF = /^(blob:|data:image\/(png|jpeg|webp);base64,)/;
const SAFE_COLOR = /^#[0-9a-fA-F]{6}$/;
const color = (c: string | undefined, fallback: string) => (c && SAFE_COLOR.test(c) ? c : fallback);

/** 한 글자 폭(em) 근사 */
export function charEm(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  if (ch === ' ') return 0.28;
  if (cp >= 0x1100 && cp <= 0x11ff) return 1;
  if (cp >= 0x3000 && cp <= 0x9fff) return 1;
  if (cp >= 0xac00 && cp <= 0xd7a3) return 0.96;
  if (/[.,:;'"!|()[\]·]/.test(ch)) return 0.32;
  if (/[0-9]/.test(ch)) return 0.58;
  if (/[A-Z%₩@#&]/.test(ch)) return 0.68;
  return 0.54;
}
export const textEm = (s: string) => [...s].reduce((sum, ch) => sum + charEm(ch), 0);

/** 단어(공백) 단위 줄바꿈, 단어가 한 줄보다 길면 글자 단위. 명시적 줄바꿈(\n) 유지 */
export function wrap(text: string, maxEm: number): string[] {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(/ +/)) {
      const candidate = line ? `${line} ${word}` : word;
      if (textEm(candidate) <= maxEm) {
        line = candidate;
        continue;
      }
      if (line) out.push(line);
      if (textEm(word) <= maxEm) {
        line = word;
        continue;
      }
      line = '';
      for (const ch of word) {
        if (textEm(line + ch) > maxEm && line) {
          out.push(line);
          line = ch;
        } else line += ch;
      }
    }
    out.push(line);
  }
  return out;
}

/** 상자(폭·최대 줄 수)에 맞는 가장 큰 글자 크기 */
export function fitText(text: string, boxW: number, maxSize: number, minSize: number, maxLines: number): { size: number; lines: string[] } {
  for (let size = maxSize; size >= minSize; size -= Math.max(1, Math.round(size * 0.06))) {
    const lines = wrap(text, boxW / size);
    if (lines.length <= maxLines) return { size, lines };
  }
  const lines = wrap(text, boxW / minSize);
  return { size: minSize, lines: lines.slice(0, maxLines) }; // 넘치면 잘림 → 화면에서 경고(검사: 길이)
}

interface TextBlockOpts {
  x: number;
  y: number;
  w: number;
  maxSize: number;
  minSize: number;
  maxLines: number;
  weight: number;
  fill: string;
  anchor?: 'start' | 'middle';
  lineHeight?: number;
  letterSpacing?: number;
}

/** 텍스트 블록을 그리고 블록 아래 y 를 돌려준다 */
function textBlock(text: string | undefined, o: TextBlockOpts): { svg: string; bottom: number; overflow: boolean } {
  if (!text || !text.trim()) return { svg: '', bottom: o.y, overflow: false };
  const all = wrap(text.trim(), o.w / o.minSize);
  const { size, lines } = fitText(text.trim(), o.w, o.maxSize, o.minSize, o.maxLines);
  const lh = size * (o.lineHeight ?? 1.32);
  const x = o.anchor === 'middle' ? o.x + o.w / 2 : o.x;
  const tspans = lines
    .map((l, i) => `<tspan x="${x.toFixed(1)}" dy="${i === 0 ? 0 : lh.toFixed(1)}">${escapeXml(l)}</tspan>`)
    .join('');
  const svg =
    `<text x="${x.toFixed(1)}" y="${(o.y + size).toFixed(1)}" font-family="${escapeXml(FONT_STACK)}" font-size="${size}" ` +
    `font-weight="${o.weight}" fill="${o.fill}" text-anchor="${o.anchor ?? 'start'}"` +
    (o.letterSpacing ? ` letter-spacing="${o.letterSpacing}"` : '') +
    `>${tspans}</text>`;
  return { svg, bottom: o.y + size + lh * (lines.length - 1) + size * 0.35, overflow: all.length > o.maxLines };
}

function imageSlot(assetId: string | null | undefined, x: number, y: number, w: number, h: number, assets: RenderAssets, mode: 'slice' | 'meet', id: string) {
  if (!assetId) return '';
  if (assets.isMock(assetId)) return mockPattern(x, y, w, h, id);
  const href = assets.url(assetId);
  if (!href || !SAFE_HREF.test(href)) {
    return `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#e7ebef"/><text x="${x + w / 2}" y="${y + h / 2}" font-family="${escapeXml(FONT_STACK)}" font-size="${Math.round(Math.min(w, h) / 14)}" fill="#6b7480" text-anchor="middle">이미지 불러오는 중</text>`;
  }
  return (
    `<clipPath id="${id}"><rect x="${x}" y="${y}" width="${w}" height="${h}"/></clipPath>` +
    `<image href="${escapeXml(href)}" x="${x}" y="${y}" width="${w}" height="${h}" preserveAspectRatio="xMidYMid ${mode}" clip-path="url(#${id})"/>`
  );
}

function mockPattern(x: number, y: number, w: number, h: number, id: string) {
  const s = Math.round(Math.min(w, h) / 12);
  return (
    `<pattern id="${id}-p" width="${s * 2}" height="${s * 2}" patternUnits="userSpaceOnUse" patternTransform="rotate(35)">` +
    `<rect width="${s * 2}" height="${s * 2}" fill="#dfe6ee"/><rect width="${s}" height="${s * 2}" fill="#cfd8e3"/></pattern>` +
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="url(#${id}-p)"/>` +
    `<text x="${x + w / 2}" y="${y + h / 2}" font-family="${escapeXml(FONT_STACK)}" font-size="${Math.round(Math.min(w, h) / 11)}" font-weight="800" fill="#b42318" fill-opacity="0.85" text-anchor="middle">MOCK · 실제 산출물 아님</text>`
  );
}

export interface RenderResult {
  svg: string;
  overflow: string[];
}

/** 엽서형: 테두리 안에 모든 글을 가운데로 모은다(1장짜리 인사·공지) */
function postcard(doc: LayoutDoc, page: LayoutPage, parts: string[], c: { m: number; accent: string; ink: string; sub: string }): RenderResult {
  const { width: W, height: H } = doc.format;
  const base = Math.min(W, H);
  const t = page.texts;
  const overflow: string[] = [];
  const pad = Math.round(c.m * 0.65);
  const gap = Math.round(base * 0.01);
  const frame = (d: number, w: number, o: number) => `<rect x="${d}" y="${d}" width="${W - 2 * d}" height="${H - 2 * d}" fill="none" stroke="${c.accent}" stroke-width="${w}" stroke-opacity="${o}"/>`;
  // 위아래 여백에만 뿌리는 점. 자리는 고정이라 언제 그려도 같은 그림이다
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 90; i++) {
    const depth = rnd() ** 1.6 * H * 0.15;
    parts.push(`<circle cx="${(rnd() * W).toFixed(0)}" cy="${(i % 2 ? depth : H - depth).toFixed(0)}" r="${(base * (0.0012 + rnd() * 0.0034)).toFixed(1)}" fill="${c.accent}" fill-opacity="${(0.15 + rnd() * 0.45).toFixed(2)}"/>`);
  }
  parts.push(frame(pad, Math.max(2, Math.round(base * 0.002)), 0.9), frame(pad + gap, 1, 0.5));

  const w = W - 2 * (pad + gap) - c.m * 1.2;
  const x = (W - w) / 2;
  const body: string[] = [];
  let y = 0;
  const block = (name: string, text: string | undefined, o: Omit<TextBlockOpts, 'x' | 'y' | 'w'>, space: number) => {
    const r = textBlock(text, { x, y, w, anchor: 'middle', ...o });
    if (!r.svg) return;
    if (r.overflow) overflow.push(name);
    body.push(r.svg);
    y = r.bottom + base * space;
  };
  const line = () => {
    body.push(`<rect x="${(W - base * 0.085) / 2}" y="${y.toFixed(1)}" width="${base * 0.085}" height="2" fill="${c.accent}"/>`);
    y += base * 0.035;
  };
  block('eyebrow', t.eyebrow, { maxSize: Math.round(base * 0.032), minSize: Math.round(base * 0.024), maxLines: 1, weight: 600, fill: c.accent, letterSpacing: Math.round(base * 0.004) }, 0.025);
  line();
  block('headline', t.headline, { maxSize: Math.round(base * 0.085), minSize: Math.round(base * 0.05), maxLines: 3, weight: 700, fill: c.ink, lineHeight: 1.32, letterSpacing: -1 }, 0.025);
  line();
  block('body', t.body, { maxSize: Math.round(base * 0.039), minSize: Math.round(base * 0.028), maxLines: 4, weight: 500, fill: c.sub, lineHeight: 1.6 }, 0.012);
  block('cta', t.cta, { maxSize: Math.round(base * 0.039), minSize: Math.round(base * 0.028), maxLines: 1, weight: 600, fill: c.ink }, 0.05);
  block('footnote', t.footnote || doc.brand.name, { maxSize: Math.round(base * 0.033), minSize: Math.round(base * 0.022), maxLines: 2, weight: 700, fill: c.accent }, 0);
  if (y > H - 2 * (pad + gap) - base * 0.06) overflow.push('layout');
  parts.push(`<g transform="translate(0 ${((H - y) / 2).toFixed(1)})">${body.join('')}</g>`);
  return { svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${escapeXml(t.headline ?? '')}">${parts.join('')}</svg>`, overflow };
}

export function renderPage(doc: LayoutDoc, index: number, assets: RenderAssets = NO_ASSETS): RenderResult {
  const page: LayoutPage = doc.pages[index];
  const { width: W, height: H } = doc.format;
  const m = Math.round(Math.min(W, H) * 0.075); // 여백
  const primary = color(doc.brand.primary, '#0B3B60');
  const accent = color(doc.brand.accent, '#2BB3A3');
  const ink = color(doc.brand.ink, '#14202B');
  const paper = color(page.background?.color ?? doc.brand.paper, '#F7F5F0');
  const dark = page.template === 'cover' || page.template === 'closing';
  const bg = dark ? primary : paper;
  const fg = dark ? '#FFFFFF' : ink;
  const sub = dark ? 'rgba(255,255,255,0.82)' : '#4A5562';
  const base = Math.min(W, H);
  const landscape = W / H >= 1.6;
  const overflow: string[] = [];
  const parts: string[] = [`<rect width="${W}" height="${H}" fill="${bg}"/>`];
  const uid = `p${index}`;

  // 배경 자산(전체 채움). 글자 대비를 위해 하단 그라데이션을 덧씌운다
  if (page.background?.asset_id) {
    parts.push(imageSlot(page.background.asset_id, 0, 0, W, H, assets, 'slice', `${uid}bg`));
    parts.push(
      `<linearGradient id="${uid}g" x1="0" y1="0" x2="0" y2="1"><stop offset="0.35" stop-color="${bg}" stop-opacity="0"/><stop offset="1" stop-color="${bg}" stop-opacity="0.92"/></linearGradient>` +
        `<rect width="${W}" height="${H}" fill="url(#${uid}g)"/>`,
    );
  }

  // 사진 칸: 가로형은 오른쪽 40%, 그 외는 상단 42%
  const tx = m;
  let ty = m;
  let tw = W - 2 * m;
  if (page.photo?.asset_id) {
    if (landscape) {
      const pw = Math.round(W * 0.4);
      parts.push(imageSlot(page.photo.asset_id, W - pw, 0, pw, H, assets, 'meet', `${uid}ph`));
      tw = W - pw - 2 * m;
    } else {
      const ph = Math.round(H * 0.42);
      parts.push(imageSlot(page.photo.asset_id, 0, 0, W, ph, assets, 'meet', `${uid}ph`));
      ty = ph + m * 0.6;
    }
  }

  if (page.template === 'postcard' && !page.photo?.asset_id && !page.texts.price && !page.texts.conditions) return postcard(doc, page, parts, { m, accent, ink: fg, sub });

  // 상단 강조 막대 + 눈썹 문구
  parts.push(`<rect x="${tx}" y="${ty}" width="${Math.round(base * 0.06)}" height="${Math.max(4, Math.round(base * 0.008))}" fill="${accent}"/>`);
  let y = ty + base * 0.03;
  const block = (name: string, text: string | undefined, o: Omit<TextBlockOpts, 'x' | 'y' | 'w'> & { w?: number }) => {
    const r = textBlock(text, { x: tx, y, w: o.w ?? tw, ...o });
    if (r.overflow) overflow.push(name);
    parts.push(r.svg);
    y = r.svg ? r.bottom + base * 0.02 : y;
  };
  const t = page.texts;
  block('eyebrow', t.eyebrow, { maxSize: Math.round(base * 0.034), minSize: Math.round(base * 0.024), maxLines: 1, weight: 600, fill: accent, letterSpacing: 1 });

  const headlineMax = page.template === 'cover' ? 0.11 : page.template === 'closing' ? 0.085 : 0.078;
  block('headline', t.headline, { maxSize: Math.round(base * headlineMax), minSize: Math.round(base * 0.045), maxLines: page.template === 'cover' ? 4 : 3, weight: 800, fill: fg, lineHeight: 1.22, letterSpacing: -1 });
  block('body', t.body, { maxSize: Math.round(base * 0.038), minSize: Math.round(base * 0.027), maxLines: page.template === 'list' ? 2 : 5, weight: 400, fill: sub, lineHeight: 1.5 });

  if (page.template === 'list' && page.items?.length) {
    page.items.slice(0, 6).forEach((item, i) => {
      const r = textBlock(item, { x: tx + base * 0.075, y, w: tw - base * 0.075, maxSize: Math.round(base * 0.037), minSize: Math.round(base * 0.027), maxLines: 2, weight: 500, fill: fg });
      const cy = y + base * 0.026;
      parts.push(`<circle cx="${tx + base * 0.026}" cy="${cy}" r="${base * 0.026}" fill="${accent}"/>`);
      parts.push(`<text x="${tx + base * 0.026}" y="${cy + base * 0.011}" font-family="${escapeXml(FONT_STACK)}" font-size="${Math.round(base * 0.03)}" font-weight="700" fill="#fff" text-anchor="middle">${i + 1}</text>`);
      parts.push(r.svg);
      if (r.overflow) overflow.push(`items[${i}]`);
      y = r.bottom + base * 0.022;
    });
  }

  // 가격·조건: 원문 그대로 강조 상자 (offer 또는 값이 있을 때)
  if (t.price && t.price.trim()) {
    const boxY = Math.max(y + base * 0.01, page.template === 'offer' ? H * 0.5 : y);
    const pr = textBlock(t.price, { x: tx + base * 0.035, y: boxY + base * 0.025, w: tw - base * 0.07, maxSize: Math.round(base * 0.075), minSize: Math.round(base * 0.04), maxLines: 2, weight: 800, fill: dark ? primary : '#FFFFFF' });
    const cr = textBlock(t.conditions, { x: tx + base * 0.035, y: pr.bottom, w: tw - base * 0.07, maxSize: Math.round(base * 0.03), minSize: Math.round(base * 0.022), maxLines: 3, weight: 500, fill: dark ? ink : 'rgba(255,255,255,0.9)' });
    const boxH = (cr.svg ? cr.bottom : pr.bottom) - boxY + base * 0.02;
    parts.push(`<rect x="${tx}" y="${boxY}" width="${tw}" height="${boxH}" rx="${Math.round(base * 0.02)}" fill="${dark ? '#FFFFFF' : primary}"/>`);
    parts.push(pr.svg, cr.svg);
    if (pr.overflow) overflow.push('price');
    if (cr.overflow) overflow.push('conditions');
    y = boxY + boxH + base * 0.03;
  } else if (t.conditions) {
    block('conditions', t.conditions, { maxSize: Math.round(base * 0.03), minSize: Math.round(base * 0.022), maxLines: 3, weight: 500, fill: sub });
  }

  // 하단: CTA(왼쪽) + 로고(오른쪽), 각주는 맨 아래
  const footY = H - m;
  const foot = textBlock(t.footnote, { x: tx, y: footY - base * 0.045, w: tw, maxSize: Math.round(base * 0.022), minSize: Math.round(base * 0.018), maxLines: 2, weight: 400, fill: sub });
  if (foot.overflow) overflow.push('footnote');
  const ctaY = (t.footnote ? footY - base * 0.11 : footY - base * 0.06) - base * 0.01;
  if (t.cta && t.cta.trim()) {
    const cta = textBlock(t.cta, { x: tx, y: ctaY, w: tw * 0.7, maxSize: Math.round(base * 0.036), minSize: Math.round(base * 0.026), maxLines: 1, weight: 700, fill: dark ? '#FFFFFF' : primary });
    if (cta.overflow) overflow.push('cta');
    parts.push(`<rect x="${tx}" y="${ctaY + base * 0.052}" width="${Math.round(base * 0.04)}" height="${Math.max(3, Math.round(base * 0.005))}" fill="${accent}"/>`, cta.svg);
  }
  if (y > ctaY && t.cta) overflow.push('layout');
  parts.push(foot.svg);
  if (doc.brand.logo_asset_id) {
    const lw = Math.round(base * 0.2);
    const lh = Math.round(base * 0.08);
    parts.push(imageSlot(doc.brand.logo_asset_id, W - m - lw, ctaY, lw, lh, assets, 'meet', `${uid}logo`));
  } else if (doc.brand.name) {
    parts.push(
      `<text x="${W - m}" y="${ctaY + base * 0.04}" font-family="${escapeXml(FONT_STACK)}" font-size="${Math.round(base * 0.03)}" font-weight="800" fill="${dark ? '#FFFFFF' : primary}" text-anchor="end">${escapeXml(doc.brand.name)}</text>`,
    );
  }
  if (doc.pages.length > 1) {
    parts.push(
      `<text x="${W - m}" y="${m + base * 0.02}" font-family="${escapeXml(FONT_STACK)}" font-size="${Math.round(base * 0.024)}" font-weight="600" fill="${sub}" text-anchor="end">${index + 1} / ${doc.pages.length}</text>`,
    );
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${escapeXml(t.headline ?? '')}">${parts.join('')}</svg>`;
  return { svg, overflow };
}

/** 새 문서 기본값 */
export function newDoc(format: LayoutDoc['format'], pages: number, brandName: string): LayoutDoc {
  return {
    schema: 'w2.layout.v1',
    format,
    brand: { primary: '#0B3B60', accent: '#2BB3A3', ink: '#14202B', paper: '#F7F5F0', logo_asset_id: null, name: brandName },
    pages: Array.from({ length: pages }, (_, i) => ({
      template: pages === 1 ? 'offer' : i === 0 ? 'cover' : i === pages - 1 ? 'closing' : 'headline',
      texts: {},
    })),
  };
}

/** 승인·잠금 전 버전을 내보낼 때 덧씌우는 표시(검수용 초안이 외부에 쓰이지 않도록) */
export function withDraftMark(svg: string, width: number, height: number): string {
  const base = Math.min(width, height);
  const mark =
    `<g opacity="0.55"><rect x="0" y="${height - base * 0.07}" width="${width}" height="${base * 0.07}" fill="#B42318"/>` +
    `<text x="${width / 2}" y="${height - base * 0.022}" font-family="${escapeXml(FONT_STACK)}" font-size="${Math.round(base * 0.032)}" font-weight="800" fill="#FFFFFF" text-anchor="middle">검수용 초안 · 승인 전 외부 사용 금지</text></g>`;
  return svg.replace(/<\/svg>$/, `${mark}</svg>`);
}
