import { expect, test } from 'vite-plus/test';
import { getAnchoredLines } from '../lib/review-chat-context.ts';

const patch = [
  'diff --git a/a.ts b/a.ts',
  '--- a/a.ts',
  '+++ b/a.ts',
  '@@ -10,4 +10,5 @@',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = 3;',
  '+const c = 4;',
  ' const d = 5;',
  ' const e = 6;',
  '',
].join('\n');

test('the lines a message points at are marked, and numbered on the side it was written on', () => {
  expect(getAnchoredLines(patch, { filePath: 'a.ts', lineNumber: 12, sectionId: 's' })).toBe(
    [
      '  10  const a = 1;',
      '  11 -const b = 2;',
      '  11 +const b = 3;',
      '> 12 +const c = 4;',
      '  13  const d = 5;',
      '  14  const e = 6;',
    ].join('\n'),
  );
  // The old side counts deleted lines, so the same number means a different row there.
  expect(
    getAnchoredLines(patch, {
      filePath: 'a.ts',
      lineNumber: 11,
      sectionId: 's',
      side: 'deletions',
    }),
  ).toContain('> 11 -const b = 2;');
});

test('a message about a whole file, or a line the patch does not hold, marks nothing', () => {
  expect(getAnchoredLines(patch, { anchor: 'file', filePath: 'a.ts', sectionId: 's' })).toBeNull();
  expect(getAnchoredLines(patch, { filePath: 'a.ts', lineNumber: 99, sectionId: 's' })).toBeNull();
});
