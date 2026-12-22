/**
 * 고정 blob 기준 patch 무결성 순수 검증(미연결).
 * 기준은 patch 끼리가 아니라 base/head blob 이다. ok 는 승인이 아니다.
 */

/** 트리 항목과 그 blob 원문(BOM·CR 보존, UTF-8 디코딩) */
export interface BlobFile { path: string; mode: string; text: string }
export interface PatchInput {
  /** null 이면 파일 추가 */
  base: BlobFile | null;
  /** null 이면 파일 삭제 */
  head: BlobFile | null;
  /** GitHub files[].patch 형식(@@ 로 시작, 끝 줄바꿈 없음). 빈 파일 추가·삭제일 때만 생략 가능 */
  patch?: string | null;
}
export type PatchKind = 'added' | 'deleted' | 'modified';
export type PatchDenyReason =
  | 'NO_FILE' | 'PATH_INVALID' | 'RENAME_UNSUPPORTED' | 'MODE_UNSUPPORTED' | 'MODE_CHANGE_UNSUPPORTED' | 'BINARY_UNSUPPORTED'
  | 'NO_CONTENT_CHANGE' | 'PATCH_MISSING' | 'HUNK_HEADER' | 'HUNK_LINE' | 'HUNK_COUNT' | 'HUNK_NO_CHANGE' | 'HUNK_RANGE' | 'HUNK_OVERLAP'
  | 'BASE_MISMATCH' | 'HEAD_MISMATCH';
export type PatchResult =
  | { ok: true; kind: PatchKind; path: string; mode: string; additions: number; deletions: number }
  | { ok: false; reason: PatchDenyReason };

/** 뒤의 함수 문맥은 검증하지 않는다 */
const HEADER = /^@@ -(\d{1,9})(?:,(\d{1,9}))? \+(\d{1,9})(?:,(\d{1,9}))? @@(?: .*)?$/s;
const NO_EOL = '\\ No newline at end of file';
/** NUL, 디코딩 손실(U+FFFD), 짝 없는 서로게이트 */
const NOT_TEXT = /[\0\uFFFD]|\p{Surrogate}/u;

const validPath = (p: string) => !p.includes('\0') && p.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
/** 줄바꿈을 포함한 줄 목록(끝 줄바꿈 유무도 비교) */
const toLines = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+/g) ?? [];
const deny = (reason: PatchDenyReason) => ({ ok: false as const, reason });

/** base 에 적용한 결과를 head 와 대조. 실패하면 사유, 성공하면 추가·삭제 줄 수 */
function applyPatch(patch: string, base: string[], head: string[]): PatchDenyReason | { additions: number; deletions: number } {
  const lines = patch.split('\n');
  const out: string[] = [];
  let [i, pos, additions, deletions] = [0, 0, 0, 0];
  while (i < lines.length) {
    const first = i === 0;
    const h = HEADER.exec(lines[i++]);
    if (!h) return 'HUNK_HEADER';
    const [oldStart, oldCount, newStart, newCount] = [h[1], h[2] ?? 1, h[3], h[4] ?? 1].map(Number);
    // 줄 수가 0 이면 시작 번호는 "그 줄 다음"을 뜻한다
    const oldAt = oldCount ? oldStart - 1 : oldStart;
    const newAt = newCount ? newStart - 1 : newStart;
    if (oldAt < 0 || newAt < 0 || oldAt + oldCount > base.length) return 'HUNK_RANGE';
    // hunk 사이에는 그대로인 줄이 하나 이상 있다(중복·역순·겹침 거부)
    if (!first && oldAt <= pos) return 'HUNK_OVERLAP';
    while (pos < oldAt) out.push(base[pos++]);
    if (out.length !== newAt) return 'HUNK_RANGE';

    const body: Array<[sign: string, text: string]> = [];
    for (; i < lines.length && !lines[i].startsWith('@'); i++) {
      const line = lines[i];
      if (!/^[ +-]/.test(line)) return 'HUNK_LINE';
      const noEol = lines[i + 1] === NO_EOL;
      if (noEol) i++;
      body.push([line[0], line.slice(1) + (noEol ? '' : '\n')]);
    }
    const [added, deleted] = ['+', '-'].map((sign) => body.filter(([s]) => s === sign).length);
    if (body.length - added !== oldCount || body.length - deleted !== newCount) return 'HUNK_COUNT';
    // 전후가 같으면 거부(빈 hunk 포함)
    const side = (skip: string) => body.map(([s, text]) => (s === skip ? '' : text)).join('');
    if (side('+') === side('-')) return 'HUNK_NO_CHANGE';
    for (const [sign, text] of body) {
      if (sign !== '+' && base[pos++] !== text) return 'BASE_MISMATCH';
      if (sign !== '-') out.push(text);
    }
    additions += added;
    deletions += deleted;
  }
  while (pos < base.length) out.push(base[pos++]);
  return out.length === head.length && out.every((l, n) => l === head[n]) ? { additions, deletions } : 'HEAD_MISMATCH';
}

/** patch 를 base 에 적용한 결과가 head 와 정확히 같을 때만 ok. 이름·모드 변경, 링크, 서브모듈, 바이너리는 거부 */
export function verifyPatch({ base, head, patch }: PatchInput): PatchResult {
  const file = head ?? base;
  if (!file) return deny('NO_FILE');
  const sides = [base, head].filter((s) => s !== null);
  if (!sides.every((s) => validPath(s.path))) return deny('PATH_INVALID');
  if (sides.some((s) => s.path !== file.path)) return deny('RENAME_UNSUPPORTED');
  if (!sides.every((s) => s.mode === '100644' || s.mode === '100755')) return deny('MODE_UNSUPPORTED');
  // patch 에 모드가 없어 검증할 수 없다
  if (sides.some((s) => s.mode !== file.mode)) return deny('MODE_CHANGE_UNSUPPORTED');
  if (sides.some((s) => NOT_TEXT.test(s.text)) || /^(GIT binary patch|Binary files )/.test(patch ?? '')) return deny('BINARY_UNSUPPORTED');
  if (base && head && base.text === head.text) return deny('NO_CONTENT_CHANGE');

  const done = { ok: true as const, kind: !base ? 'added' as const : !head ? 'deleted' as const : 'modified' as const, path: file.path, mode: file.mode };
  if (!patch) return sides.every((s) => s.text === '') ? { ...done, additions: 0, deletions: 0 } : deny('PATCH_MISSING');
  const applied = applyPatch(patch, toLines(base?.text ?? ''), toLines(head?.text ?? ''));
  return typeof applied === 'string' ? deny(applied) : { ...done, ...applied };
}

export type PathSetResult = { ok: true; paths: string[] } | { ok: false; reason: 'PATHS_EMPTY' | 'PATH_INVALID' | 'PATHS_DUPLICATE' | 'PATHS_MISMATCH' };

/** 트리 차이·파일 목록·diff 의 변경 경로가 중복 없이 같은 집합인가*/
export function verifyPathSets(tree: readonly string[], files: readonly string[], diff: readonly string[]): PathSetResult {
  const lists = [tree, files, diff];
  if (lists.every((l) => l.length === 0)) return { ok: false, reason: 'PATHS_EMPTY' };
  if (!lists.every((l) => l.every(validPath))) return { ok: false, reason: 'PATH_INVALID' };
  const sets = lists.map((l) => new Set(l));
  if (sets.some((s, n) => s.size !== lists[n].length)) return { ok: false, reason: 'PATHS_DUPLICATE' };
  const same = sets.every((s) => s.size === tree.length && tree.every((p) => s.has(p)));
  return same ? { ok: true, paths: [...tree].sort() } : { ok: false, reason: 'PATHS_MISMATCH' };
}
