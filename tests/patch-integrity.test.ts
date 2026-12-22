import { describe, expect, it } from 'vitest';
import { verifyPatch, verifyPathSets, type BlobFile, type PatchDenyReason } from '../netlify/lib/devloop/patchIntegrity';

const f = (text: string, o: Partial<BlobFile> = {}): BlobFile => ({ path: 'src/x.ts', mode: '100644', text, ...o });
const NO = '\\ No newline at end of file';
const BASE = 'a\nb\nc\nd\ne\nf\n';
const HEAD = 'a\nB\nc\nd\nE\nE2\nf\n';
const H1 = '@@ -1,3 +1,3 @@\n a\n-b\n+B\n c';
const H2 = '@@ -5,2 +5,3 @@ fn()\n-e\n+E\n+E2\n f';
const PATCH = `${H1}\n${H2}`;
const check = (patch: string | undefined, base: string | null = BASE, head: string | null = HEAD) =>
  verifyPatch({ base: base === null ? null : f(base), head: head === null ? null : f(head), patch });
const no = (reason: PatchDenyReason) => ({ ok: false, reason });

describe('verifyPatch 통과', () => {
  it('여러 hunk 의 줄 수와 경로·모드를 돌려준다', () => {
    expect(check(PATCH)).toEqual({ ok: true, kind: 'modified', path: 'src/x.ts', mode: '100644', additions: 3, deletions: 2 });
  });
  it.each<[string, string | null, string | null, string | undefined, object]>([
    ['추가', null, 'a\nb\n', '@@ -0,0 +1,2 @@\n+a\n+b', { kind: 'added', additions: 2 }],
    ['삭제', 'a\n', null, '@@ -1 +0,0 @@\n-a', { kind: 'deleted', deletions: 1 }],
    ['빈 파일 추가', null, '', undefined, { kind: 'added', additions: 0 }],
    ['빈 파일 삭제', '', null, '', { kind: 'deleted', deletions: 0 }],
    ['끝 줄바꿈 제거', 'a\n', 'a', `@@ -1 +1 @@\n-a\n+a\n${NO}`, {}],
    ['끝 줄바꿈 추가', 'a', 'a\n', `@@ -1 +1 @@\n-a\n${NO}\n+a`, {}],
    ['양쪽 끝 줄바꿈 없음', 'a\nb', 'A\nb', `@@ -1,2 +1,2 @@\n-a\n+A\n b\n${NO}`, {}],
    ['context 없는 삽입', 'a\nb\n', 'a\nx\nb\n', '@@ -1,0 +2 @@\n+x', {}],
    ['context 없는 삭제', 'a\nx\nb\n', 'a\nb\n', '@@ -2 +1,0 @@\n-x', {}],
    ['표식·헤더처럼 보이는 내용', '-- a\n', '@@ -1 +1 @@\n', '@@ -1 +1 @@\n--- a\n+@@ -1 +1 @@', {}],
    ['CRLF·U+2028', 'a\r\n', 'a\u2028\n', '@@ -1 +1 @@\n-a\r\n+a\u2028', {}],
  ])('%s', (_n, base, head, patch, want) => expect(check(patch, base, head)).toMatchObject({ ok: true, ...want }));
});

describe('verifyPatch 거부', () => {
  it.each<[string, string | undefined, PatchDenyReason]>([
    ['patch 없음', undefined, 'PATCH_MISSING'],
    ['빈 patch', '', 'PATCH_MISSING'],
    ['파일 머리 포함', `--- a/x\n+++ b/x\n${PATCH}`, 'HUNK_HEADER'],
    ['깨진 헤더', PATCH.replace('@@ -1,3', '@@ -1,'), 'HUNK_HEADER'],
    ['합친 diff 헤더', PATCH.replace('@@ -1,3', '@@@ -1,3 -1,3'), 'HUNK_HEADER'],
    ['본문 없는 hunk', '@@ -1,3 +1,3 @@', 'HUNK_COUNT'],
    ['0줄 hunk', '@@ -1,0 +1,0 @@', 'HUNK_NO_CHANGE'],
    ['context 만 있는 hunk', `${H1}\n@@ -5 +5 @@\n e`, 'HUNK_NO_CHANGE'],
    ['줄 단위로 잘림', PATCH.slice(0, PATCH.lastIndexOf('\n')), 'HUNK_COUNT'],
    ['줄 중간에서 잘림', PATCH.replace('+E2', '+E'), 'HEAD_MISMATCH'],
    ['끝에 줄 추가', `${PATCH}\n+z`, 'HUNK_COUNT'],
    ['끝 줄바꿈', `${PATCH}\n`, 'HUNK_LINE'],
    ['접두어 없는 줄', PATCH.replace(' c', 'c'), 'HUNK_LINE'],
    ['hunk 누락(뒤)', H1, 'HEAD_MISMATCH'],
    ['hunk 누락(앞)', H2, 'HEAD_MISMATCH'],
    ['hunk 중복', `${H1}\n${H1}`, 'HUNK_OVERLAP'],
    ['hunk 역순', `${H2}\n${H1}`, 'HUNK_OVERLAP'],
    ['hunk 겹침', `${H1}\n@@ -3,3 +3,4 @@\n c\n d\n-e\n+E\n+E2`, 'HUNK_OVERLAP'],
    ['헤더 줄 수', PATCH.replace('-1,3', '-1,4'), 'HUNK_COUNT'],
    ['base 시작 번호 0', PATCH.replace('-1,3', '-0,3'), 'HUNK_RANGE'],
    ['base 범위 초과', PATCH.replace('-5,2', '-6,2'), 'HUNK_RANGE'],
    ['맞닿은 hunk', PATCH.replace('-5,2', '-4,2'), 'HUNK_OVERLAP'],
    ['base 위치 어긋남', PATCH.replace('-1,3', '-2,3'), 'HUNK_RANGE'],
    ['head 위치 어긋남', PATCH.replace('+5,3', '+6,3'), 'HUNK_RANGE'],
    ['양쪽 위치가 같이 어긋남', PATCH.replace('-1,3 +1,3', '-2,3 +2,3'), 'BASE_MISMATCH'],
    ['틀린 context', PATCH.replace(' c', ' C'), 'BASE_MISMATCH'],
    ['틀린 삭제 줄', PATCH.replace('-b', '-x'), 'BASE_MISMATCH'],
    ['틀린 추가 줄', PATCH.replace('+B', '+x'), 'HEAD_MISMATCH'],
    ['없는 줄바꿈 표식', `${PATCH}\n${NO}`, 'BASE_MISMATCH'],
    ['표식 중복', `${PATCH}\n${NO}\n${NO}`, 'HUNK_LINE'],
    ['다른 표식 문구', `${PATCH}\n\\ No`, 'HUNK_LINE'],
    ['표식으로 시작', PATCH.replace(' a', NO), 'HUNK_LINE'],
    ['바이너리 patch', 'Binary files a/x and b/x differ', 'BINARY_UNSUPPORTED'],
  ])('%s', (_n, patch, reason) => expect(check(patch)).toEqual(no(reason)));

  it('줄바꿈 표식 누락·중간 표식', () => {
    expect(check('@@ -1 +1 @@\n-a\n+b', 'a', 'b\n')).toEqual(no('BASE_MISMATCH'));
    expect(check('@@ -1 +1 @@\n-a\n+b', 'a\n', 'b')).toEqual(no('HEAD_MISMATCH'));
    expect(check(`@@ -1 +1,2 @@\n-a\n+b\n${NO}\n+c`, 'a\n', 'bc\n')).toEqual(no('HEAD_MISMATCH'));
  });

  it('실제 변경 앞·뒤에 붙은 무변경 hunk', () => {
    const run = (a: string, c: string) => check(`@@ -1 +1 @@\n-a\n+${a}\n@@ -3 +3 @@\n-c\n+${c}`, 'a\nb\nc\n', `${a}\nb\n${c}\n`);
    expect(run('A', 'C')).toMatchObject({ ok: true });
    for (const r of [run('a', 'C'), run('A', 'c')]) expect(r).toEqual(no('HUNK_NO_CHANGE'));
  });

  it('두 곳이 같은 잘못된 patch 를 줘도 blob 과 다르면 거부', () => {
    const wrong = PATCH.replace('+E2', '+evil');
    const fromDiff = `diff --git a/x b/x\n${wrong}`.replace(/^.*\n/, '');
    expect(fromDiff).toBe(wrong);
    for (const p of [wrong, fromDiff]) expect(check(p)).toEqual(no('HEAD_MISMATCH'));
  });

  it.each<[string, BlobFile | null, BlobFile | null, PatchDenyReason]>([
    ['파일 없음', null, null, 'NO_FILE'],
    ['경로', null, f('a\n', { path: '../x' }), 'PATH_INVALID'],
    ['이름 변경', f(BASE, { path: 'y' }), f(HEAD), 'RENAME_UNSUPPORTED'],
    ['심볼릭 링크', null, f('a', { mode: '120000' }), 'MODE_UNSUPPORTED'],
    ['서브모듈', f('a', { mode: '160000' }), null, 'MODE_UNSUPPORTED'],
    ['내용과 함께 모드 변경', f(BASE), f(HEAD, { mode: '100755' }), 'MODE_CHANGE_UNSUPPORTED'],
    ['NUL', f(BASE), f('a\0'), 'BINARY_UNSUPPORTED'],
    ['디코딩 손실', f('\uFFFD'), f(HEAD), 'BINARY_UNSUPPORTED'],
    ['짝 없는 서로게이트', f(BASE), f('\uD800'), 'BINARY_UNSUPPORTED'],
    ['같은 내용', f(BASE), f(BASE), 'NO_CONTENT_CHANGE'],
  ])('%s', (_n, base, head, reason) => expect(verifyPatch({ base, head, patch: PATCH })).toEqual(no(reason)));
});

describe('verifyPathSets', () => {
  it('순서와 무관하게 같은 집합만 통과', () => {
    expect(verifyPathSets(['x', 'y'], ['y', 'x'], ['x', 'y'])).toEqual({ ok: true, paths: ['x', 'y'] });
  });
  it('한 곳이라도 중복 x·누락 y, 누락, 추가, 다른 경로면 거부', () => {
    const cases = [[['x', 'x'], 'PATHS_DUPLICATE'], [['x'], 'PATHS_MISMATCH'], [[], 'PATHS_MISMATCH'], [['x', 'y', 'z'], 'PATHS_MISMATCH'],
      [['x', 'Y'], 'PATHS_MISMATCH'], [['x', './y'], 'PATH_INVALID']] as const;
    for (const [bad, reason] of cases) for (const at of [0, 1, 2]) {
      const [a, b, c] = [0, 1, 2].map((n) => (n === at ? bad : ['x', 'y']));
      expect(verifyPathSets(a, b, c)).toEqual({ ok: false, reason });
    }
    expect(verifyPathSets(['x', 'x'], ['x', 'x'], ['x', 'x'])).toEqual({ ok: false, reason: 'PATHS_DUPLICATE' });
    expect(verifyPathSets([], [], [])).toEqual({ ok: false, reason: 'PATHS_EMPTY' });
  });
});
