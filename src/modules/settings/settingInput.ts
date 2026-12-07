import type { Json } from '../../types/settings';

export type ParseResult = { ok: true; value: Json } | { ok: false; error: string };

function jsonType(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

/**
 * 설정 JSON 입력 검증 (클라이언트 1차 검증, 서버 RPC가 최종 검증).
 *  - JSON 문법
 *  - 최상위 타입 유지
 *  - 객체인 경우 기존 키 누락 금지 (오타로 설정이 사라지는 것을 방지)
 *  - 크기 제한
 */
export function parseSettingInput(text: string, current: Json): ParseResult {
  if (text.length > 20_000) return { ok: false, error: '값이 너무 큽니다 (최대 20,000자).' };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, error: 'JSON 형식이 올바르지 않습니다.' };
  }
  const expected = jsonType(current);
  const actual = jsonType(value);
  if (expected !== actual) return { ok: false, error: `값의 형식이 바뀌었습니다 (기존: ${expected}, 입력: ${actual}).` };

  if (actual === 'object' && current && typeof current === 'object' && !Array.isArray(current)) {
    const missing = Object.keys(current).filter((k) => !(k in (value as Record<string, unknown>)));
    if (missing.length > 0) return { ok: false, error: `기존 항목이 누락되었습니다: ${missing.join(', ')}` };
  }
  return { ok: true, value: value as Json };
}
