/**
 * The agent in the review chat is a general coding agent. It starts knowing the
 * repository's folder and nothing about the review on screen.
 *
 * These helpers write what it's missing, as text the agent reads: once, what is
 * being reviewed and how replies are shown, and with each message, where the
 * reviewer is looking.
 */

import type {
  NarrativeWalkthrough,
  RepositoryState,
  ReviewChatAnchor,
  ReviewSource,
} from '../types.ts';
import { parseHunkHeader } from './narrative-walkthrough-diff.js';

/** Lines shown on each side of the lines a message points at. A design choice: enough to read the code in place. */
const ANCHOR_CONTEXT_LINES = 6;
/** A long pull request description is cut here, so it can't crowd out the rest of the first message. */
const MAX_DESCRIPTION_CHARS = 4000;

/** The git command that prints the change under review, so the agent reads the real diff itself. */
const getDiffCommand = (source: ReviewSource) => {
  switch (source.type) {
    case 'working-tree':
      return 'git diff HEAD (plus untracked files from git status)';
    case 'commit':
      return `git show ${source.ref}`;
    case 'branch':
      return `git diff ${source.ref}...HEAD`;
    case 'branch-diff':
      return `git diff ${source.baseRef} ${source.headRef}`;
    case 'branch-working-tree':
      return `git diff ${source.baseRef ?? `$(git merge-base ${source.ref} HEAD)`} (includes uncommitted changes)`;
    case 'range':
      return `git diff ${source.base}${source.symmetric ? '...' : '..'}${source.head}`;
    case 'pull-request': {
      if (source.number == null) {
        return null;
      }
      const refs = `refs/codiff/${source.provider === 'gitlab' ? 'merge-requests' : 'pull-requests'}/${source.number}`;
      return `git diff $(git merge-base ${refs}/base ${refs}/head) ${refs}/head`;
    }
  }
};

/**
 * Agent-facing. Opens a conversation: what is under review, how to read it, and
 * how the reviewer sees replies. Sent once, with the first message.
 */
export const describeReview = (state: RepositoryState) => {
  const { source } = state;
  const diffCommand = getDiffCommand(source);
  const onDisk =
    source.type === 'working-tree' || source.type === 'branch-working-tree'
      ? 'The files on disk are the changed versions.'
      : 'The files on disk may be a different revision from the change under review. Check with git before you rely on a file, and before you edit one.';
  const lines = [
    'You are working with a human reviewer inside Codiff, a code review app. They read a change on the left and talk to you in a pane beside it.',
    '',
    `Repository: ${state.root}`,
    source.type === 'pull-request'
      ? `Under review: ${source.provider === 'gitlab' ? 'merge request' : 'pull request'} ${source.url}${source.title ? ` — ${source.title}` : ''}`
      : `Under review: ${JSON.stringify(source)}`,
    ...(diffCommand ? [`To read the change: ${diffCommand}`] : []),
    onDisk,
    '',
    `Changed files (${state.files.length}):`,
    ...state.files.map((file) => `- ${file.path} (${file.status})`),
    ...(source.type === 'pull-request' && source.description
      ? [
          '',
          'Description written by the author. It states intent and is not proof of what the code does:',
          source.description.slice(0, MAX_DESCRIPTION_CHARS),
        ]
      : []),
    '',
    'How to answer:',
    '- Answer the question that was asked, in plain words, for someone who has not read this code. Say what a term means the first time you use it.',
    '- When asked why something exists, first work out whether it is needed. If it is not, say so plainly.',
    '- Give your own view when it helps, and say that it is your view. Read the code before you claim how it behaves.',
    '- Only change files or run commands that change things when the reviewer asks for a change.',
    '- Replies are shown as Markdown in a narrow pane.',
    '- When you name a file, function or line, link it where you name it: [label](path/from/repository/root.ts#L42). A link to a changed file moves the review to it. A link to any other file opens it in the editor. Link a web page only with its full https address.',
  ];
  return lines.join('\n');
};

/**
 * A line number alone leaves the agent to find the line itself, and in a diff
 * it can land on the wrong one. `getAnchoredLines` returns the lines a message
 * points at, marked with `>`, with a few lines either side.
 *
 * It returns null for a message about a whole file, or when the patch doesn't
 * hold the line.
 */
export const getAnchoredLines = (patch: string, anchor: ReviewChatAnchor) => {
  if (anchor.anchor === 'file' || anchor.lineNumber == null) {
    return null;
  }

  const rows: Array<{ newLine?: number; oldLine?: number; sign: string; text: string }> = [];
  const lines = patch.split('\n');
  let oldLine = 0;
  let newLine = 0;
  let insideHunk = false;
  for (const [index, line] of lines.entries()) {
    const header = parseHunkHeader(line);
    if (header) {
      oldLine = header.deletionStart;
      newLine = header.additionStart;
      insideHunk = true;
      continue;
    }
    // Skip file headers, "\ No newline at end of file", and the empty tail after the last newline.
    if (!insideHunk || line.startsWith('\\') || (line === '' && index === lines.length - 1)) {
      continue;
    }
    const text = line.slice(1);
    if (line.startsWith('+')) {
      rows.push({ newLine: newLine++, sign: '+', text });
    } else if (line.startsWith('-')) {
      rows.push({ oldLine: oldLine++, sign: '-', text });
    } else {
      rows.push({ newLine: newLine++, oldLine: oldLine++, sign: ' ', text });
    }
  }

  const endSide = anchor.side ?? 'additions';
  const findRow = (lineNumber: number, side: 'additions' | 'deletions', from: number) =>
    rows.findIndex(
      (row, index) =>
        index >= from && (side === 'deletions' ? row.oldLine : row.newLine) === lineNumber,
    );
  const first = findRow(
    anchor.startLineNumber ?? anchor.lineNumber,
    anchor.startSide ?? endSide,
    0,
  );
  const last = first === -1 ? -1 : findRow(anchor.lineNumber, endSide, first);
  if (last === -1) {
    return null;
  }

  const sliceStart = Math.max(0, first - ANCHOR_CONTEXT_LINES);
  return rows
    .slice(sliceStart, last + ANCHOR_CONTEXT_LINES + 1)
    .map((row, offset) => {
      const index = sliceStart + offset;
      const marker = index >= first && index <= last ? '>' : ' ';
      // Number every row on the side the reviewer pointed at, so the numbers run in one sequence.
      const lineNumber =
        endSide === 'deletions' ? (row.oldLine ?? row.newLine) : (row.newLine ?? row.oldLine);
      return `${marker} ${lineNumber} ${row.sign}${row.text}`;
    })
    .join('\n');
};

/**
 * Agent-facing. Says where the reviewer is looking when they send a message:
 * the lines it was written on, or the walkthrough stop on screen. Returns null
 * when there is nothing to add.
 */
export const describeReviewerFocus = (
  state: RepositoryState,
  walkthrough: NarrativeWalkthrough | null,
  walkthroughStopId: string | undefined,
  anchor: ReviewChatAnchor | undefined,
) => {
  if (anchor) {
    const section = state.files
      .find((file) => file.path === anchor.filePath)
      ?.sections.find((candidate) => candidate.id === anchor.sectionId);
    const anchoredLines = section?.patch ? getAnchoredLines(section.patch, anchor) : null;
    const side = anchor.side === 'deletions' ? 'old' : 'new';
    return anchoredLines
      ? `The reviewer wrote this on ${anchor.filePath}, on the lines marked ">" (${side} side of the diff). Words like "this" or "here" mean those lines:\n${anchoredLines}`
      : `The reviewer wrote this on the file ${anchor.filePath}.`;
  }

  const stop = walkthrough?.chapters
    .flatMap((chapter) => chapter.stops)
    .find((candidate) => candidate.id === walkthroughStopId);
  if (!stop) {
    return null;
  }
  const files = [...new Set(stop.hunks.map((hunk) => hunk.path))].join(', ');
  return `The reviewer is reading a guided walkthrough of the change and is on the stop "${stop.title ?? stop.summary ?? stop.id}" (${files}). A question with no other subject is about that stop.`;
};
