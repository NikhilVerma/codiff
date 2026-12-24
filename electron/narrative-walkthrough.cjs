// @ts-check

// Narrative walkthrough generation and normalization trust boundary.

const { createHash } = require('node:crypto');
const {
  cleanText,
  normalizeEnum,
  oneLine,
  parseJSONMessage,
  truncate,
} = require('./agent-shared.cjs');
const { DEFAULT_AGY_MODEL, readAgyConfiguredDefaultModel } = require('./agy.cjs');
const { getOpenAIModelReasoningEffort } = require('./codex.cjs');
const {
  AGENTS,
  CHANGE_TYPES,
  ICONS,
  IMPORTANCES,
  MAX_HUNKS_PER_WALKTHROUGH_GROUP,
  MAX_WALKTHROUGH_CHAPTERS,
  MAX_WALKTHROUGH_STOPS,
  narrativeWalkthroughResponseSchema,
  narrativeWalkthroughSchema,
} = require('./narrative-walkthrough-schema.cjs');
const {
  buildAnchorDisplay,
  getSectionWalkthroughHunks,
  hunkDisplayEnd,
  hunkDisplayStart,
  isGeneratedWalkthroughFile,
  isSyntheticWalkthroughHunk,
  sumHunkLineCounts,
} = require('../core/lib/narrative-walkthrough-diff.cjs');

/**
 * @typedef {import('../core/types.ts').ChangedFile} ChangedFile
 * @typedef {import('../core/types.ts').DiffSection} DiffSection
 * @typedef {import('../core/types.ts').NarrativeWalkthrough} NarrativeWalkthrough
 * @typedef {import('../core/types.ts').NarrativeWalkthroughResult} NarrativeWalkthroughResult
 * @typedef {import('../core/types.ts').RepositoryState} RepositoryState
 * @typedef {import('../core/types.ts').WalkthroughContext} WalkthroughContext
 * @typedef {import('./agent.cjs').Agent} Agent
 * @typedef {import('./agent.cjs').AgentOptions} AgentOptions
 */

const MAX_PROSE_CHARS = 4_000;
const MAX_TOTAL_PATCH_CHARS = 60_000;
const MAX_LARGE_TOTAL_PATCH_CHARS = 35_000;
const MAX_HUGE_TOTAL_PATCH_CHARS = 120_000;
const MAX_SMALL_SECTION_PATCH_CHARS = 8_000;
const MAX_SECTION_PATCH_CHARS = 2_500;
const MAX_LARGE_SECTION_PATCH_CHARS = 700;
const BASE_WALKTHROUGH_TIMEOUT_MS = 90_000;
const MAX_WALKTHROUGH_TIMEOUT_MS = 300_000;
const INCLUDED_WALKTHROUGH_FILES = 8;
const INCLUDED_WALKTHROUGH_HUNKS = 12;
const TIMEOUT_MS_PER_EXTRA_FILE = 1_000;
const TIMEOUT_MS_PER_EXTRA_HUNK = 2_000;
const LARGE_WALKTHROUGH_HUNK_THRESHOLD = 100;
/** A design choice. Above this many files, the agent reads more code and can write more chapters. */
const HUGE_WALKTHROUGH_FILE_THRESHOLD = 100;
/** A design choice: roughly how many files a reviewer can hold in mind as one idea. */
const FILES_PER_WALKTHROUGH_STOP = 12;
/** A design choice: the most stops the prompt asks for, however large the change. */
const MAX_TARGET_STOPS = 60;
/** A design choice: the most chapters the prompt asks for, so the order stays readable. */
const MAX_TARGET_CHAPTERS = 12;
const WALKTHROUGH_CACHE_KEY_VERSION = 1;

/** @param {unknown} value @param {string} [fallback] */
const cleanRich = (value, fallback = '') => {
  const text = typeof value === 'string' ? value : fallback;
  const trimmed = text.trim();
  if (trimmed.length <= MAX_PROSE_CHARS) {
    return trimmed;
  }

  return `${trimmed.slice(0, MAX_PROSE_CHARS)}…`;
};

/** @param {string} line */
const isCommitTitleLine = (line) => {
  const title = line.trim();
  return title.length > 0 && title.length <= 72 && !/[.!?]$/.test(title);
};

/** @param {string} body @param {string} title */
const stripLeadingCommitTitle = (body, title) => {
  if (!body || !title) {
    return body;
  }
  const lines = body.split(/\r?\n/);
  const titleIndex = lines.findIndex((line) => line.trim());
  if (titleIndex === -1 || lines[titleIndex].trim() !== title.trim()) {
    return body;
  }
  let nextIndex = titleIndex + 1;
  while (nextIndex < lines.length && !lines[nextIndex].trim()) {
    nextIndex += 1;
  }
  return [...lines.slice(0, titleIndex), ...lines.slice(nextIndex)].join('\n').trim();
};

/** @param {unknown} value */
const normalizeStringArray = (value) => {
  const strings = [];
  for (const item of Array.isArray(value) ? value : []) {
    const text = oneLine(item);
    if (text && !strings.includes(text)) {
      strings.push(text);
    }
  }
  return strings;
};

/** @param {unknown} value */
const normalizeGeneratedAt = (value) => {
  if (typeof value === 'string' && value.trim()) {
    return value.trim();
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  return '';
};

/** @param {any} input */
const isLegacyV3Walkthrough = (input) =>
  input?.version === 3 ||
  (Array.isArray(input?.chapters) &&
    input.chapters.some((chapter) =>
      (chapter?.stops || []).some((stop) => Array.isArray(stop?.anchors)),
    )) ||
  (Array.isArray(input?.support) && input.support.some((item) => Array.isArray(item?.files)));

/** @param {string} status */
const defaultSideForStatus = (status) => {
  if (status === 'added' || status === 'untracked') {
    return 'additions';
  }

  if (status === 'deleted') {
    return 'deletions';
  }

  return 'both';
};

/**
 * @param {ReadonlyArray<ChangedFile>} files
 * @param {ReadonlyMap<string, string>} [idByAlias] The digest's short names, each for a hunk id or a file path.
 */
const indexFiles = (files, idByAlias = new Map()) => {
  const hunkById = new Map();
  const hunksByFileId = new Map();
  const generatedHunkIds = new Set();
  for (const file of files) {
    const fileHunks = [];
    hunksByFileId.set(file.path, fileHunks);
    for (const section of file.sections || []) {
      for (const hunk of getSectionWalkthroughHunks(file, section)) {
        hunkById.set(hunk.id, hunk);
        fileHunks.push(hunk);
        if (isGeneratedWalkthroughFile(file)) {
          generatedHunkIds.add(hunk.id);
        }
      }
    }
  }
  for (const [alias, id] of idByAlias) {
    const hunk = hunkById.get(id);
    if (hunk) {
      hunkById.set(alias, hunk);
    }
    const fileHunks = hunksByFileId.get(id);
    if (fileHunks) {
      hunksByFileId.set(alias, fileHunks);
    }
  }

  return { generatedHunkIds, hunkById, hunksByFileId };
};

const resolveHunks = (hunkIds, index) => {
  const hunks = [];
  for (const hunkId of hunkIds) {
    const hunk = index.hunkById.get(hunkId);
    if (!hunk) {
      return null;
    }
    hunks.push(hunk);
  }
  return hunks;
};

const normalizeAnchor = (hunk) => {
  const path = hunk.path;
  const side = defaultSideForStatus(hunk.status);
  const startLine = hunkDisplayStart(hunk);
  const endLine = hunkDisplayEnd(hunk);

  /** @type {Record<string, unknown>} */
  const normalized = {
    display: buildAnchorDisplay(path, [hunk]),
    side,
    sectionId: hunk.sectionId,
    sectionKind: hunk.sectionKind,
  };
  if (startLine !== undefined) {
    normalized.startLine = startLine;
  }
  if (endLine !== undefined) {
    normalized.endLine = endLine;
  }

  return normalized;
};

const normalizeHunk = (hunk) => {
  /** @type {Record<string, unknown>} */
  const normalized = {
    added: hunk.added,
    anchor: normalizeAnchor(hunk),
    additionEnd: hunk.additionEnd,
    additionStart: hunk.additionStart,
    deleted: hunk.deleted,
    deletionEnd: hunk.deletionEnd,
    deletionStart: hunk.deletionStart,
    id: hunk.id,
    kind: isSyntheticWalkthroughHunk(hunk) ? 'synthetic' : 'patch',
    path: hunk.path,
    status: hunk.status,
  };
  if (hunk.oldPath) {
    normalized.oldPath = hunk.oldPath;
  }
  return normalized;
};

/**
 * @param {any} note
 * @param {ReadonlySet<string>} hunkIds
 * @param {ReturnType<typeof indexFiles>} index
 */
const normalizeHunkNote = (note, hunkIds, index) => {
  const requestedHunkId = oneLine(note?.hunkId);
  const hunkId = index.hunkById.get(requestedHunkId)?.id || requestedHunkId;
  const body = cleanText(note?.body);
  if (!hunkId || !body || !hunkIds.has(hunkId)) {
    return null;
  }
  return { body, hunkId };
};

/** @param {any} input */
const getAuthoredGroups = (input) => [
  ...(Array.isArray(input?.chapters) ? input.chapters : []).flatMap((chapter) =>
    Array.isArray(chapter?.stops) ? chapter.stops : [],
  ),
  ...(Array.isArray(input?.support) ? input.support : []),
];

/**
 * A file's changes can be split: one stop names a few of its hunks, and another
 * takes the rest of the file. The stop taking the rest may come first, so it
 * has to know which hunks are spoken for. `getNamedHunkIds` collects them.
 *
 * @param {any} input
 * @param {ReturnType<typeof indexFiles>} index
 */
const getNamedHunkIds = (input, index) =>
  new Set(
    getAuthoredGroups(input)
      .flatMap((group) => normalizeStringArray(group?.hunkIds))
      .flatMap((hunkId) => index.hunkById.get(hunkId)?.id ?? []),
  );

/**
 * @param {any} item
 * @param {string} fallbackId
 * @param {ReturnType<typeof indexFiles>} index
 * @param {{ covered: ReadonlySet<string>; named: ReadonlySet<string> }} hunkIdsInUse
 */
const normalizeHunkGroup = (item, fallbackId, index, { covered, named }) => {
  const id = oneLine(item?.id) || fallbackId;
  const hunkIds = normalizeStringArray(item?.hunkIds);
  if (!id || hunkIds.length > MAX_HUNKS_PER_WALKTHROUGH_GROUP) {
    return null;
  }

  const namedHunks = resolveHunks(hunkIds, index);
  if (!namedHunks || namedHunks.length !== hunkIds.length) {
    return null;
  }
  const fileHunks = normalizeStringArray(item?.fileIds)
    .flatMap((fileId) => index.hunksByFileId.get(fileId) ?? [])
    .filter((hunk) => !named.has(hunk.id) && !covered.has(hunk.id));
  // Each hunk shows once. A stop that names one an earlier stop has keeps its other hunks.
  const selectedHunks = [
    ...new Set([...namedHunks.filter((hunk) => !covered.has(hunk.id)), ...fileHunks]),
  ];
  if (selectedHunks.length === 0) {
    return null;
  }

  const lineCount = sumHunkLineCounts(selectedHunks);
  const selectedHunkIds = new Set(selectedHunks.map((hunk) => hunk.id));

  /** @type {Record<string, unknown>} */
  const normalized = {
    added: lineCount.added,
    deleted: lineCount.deleted,
    hunkIds: selectedHunks.map((hunk) => hunk.id),
    hunks: selectedHunks.map(normalizeHunk),
    id,
  };

  const title = cleanText(item?.title);
  if (title) {
    normalized.title = title;
  }
  const summary = cleanText(item?.summary);
  if (summary) {
    normalized.summary = summary;
  }
  const changeType = normalizeEnum(item?.changeType, CHANGE_TYPES, undefined);
  if (changeType) {
    normalized.changeType = changeType;
  }
  const commitNote = cleanText(item?.commitNote);
  if (commitNote) {
    normalized.commitNote = commitNote;
  }

  const notes = [];
  const notedHunkIds = new Set();
  for (const note of Array.isArray(item?.notes) ? item.notes : []) {
    const normalizedNote = normalizeHunkNote(note, selectedHunkIds, index);
    if (!normalizedNote || notedHunkIds.has(normalizedNote.hunkId)) {
      continue;
    }
    notes.push(normalizedNote);
    notedHunkIds.add(normalizedNote.hunkId);
  }
  if (notes.length > 0) {
    normalized.notes = notes;
  }

  return normalized;
};

const normalizeChapters = (input, index, coveredHunkIds, namedHunkIds) => {
  const chapters = [];
  const chapterIds = new Set();
  const itemIds = new Set();
  let stopCount = 0;

  for (const chapter of Array.isArray(input?.chapters) ? input.chapters : []) {
    if (chapters.length >= MAX_WALKTHROUGH_CHAPTERS || stopCount >= MAX_WALKTHROUGH_STOPS) {
      break;
    }

    const id = oneLine(chapter?.id) || `chapter-${chapters.length + 1}`;
    if (chapterIds.has(id)) {
      continue;
    }

    const stops = [];
    for (const stop of Array.isArray(chapter?.stops) ? chapter.stops : []) {
      if (stopCount >= MAX_WALKTHROUGH_STOPS) {
        break;
      }

      const group = normalizeHunkGroup(stop, `${id}-stop-${stops.length + 1}`, index, {
        covered: coveredHunkIds,
        named: namedHunkIds,
      });
      if (!group || itemIds.has(group.id)) {
        continue;
      }

      const prose = cleanRich(stop?.prose);
      if (!prose) {
        continue;
      }

      group.importance = normalizeEnum(stop?.importance, IMPORTANCES, 'normal');
      group.prose = prose;
      stops.push(group);
      itemIds.add(group.id);
      stopCount += 1;
      for (const hunkId of group.hunkIds) {
        coveredHunkIds.add(hunkId);
      }
    }

    if (stops.length === 0) {
      continue;
    }

    chapterIds.add(id);
    chapters.push({
      blurb: cleanText(chapter?.blurb),
      icon: normalizeEnum(chapter?.icon, ICONS, 'path'),
      id,
      stops,
      title: cleanText(chapter?.title, 'Chapter'),
    });
  }

  return { chapters, itemIds, stopCount };
};

const normalizeAuthoredSupport = (input, index, coveredHunkIds, namedHunkIds, itemIds) => {
  const support = [];
  for (const item of Array.isArray(input?.support) ? input.support : []) {
    const group = normalizeHunkGroup(item, `support-${support.length + 1}`, index, {
      covered: coveredHunkIds,
      named: namedHunkIds,
    });
    if (!group || itemIds.has(group.id)) {
      continue;
    }

    group.reason = group.hunkIds.every((hunkId) => index.generatedHunkIds.has(hunkId))
      ? 'Generated files'
      : cleanText(item?.reason, 'Other changes');
    const note = cleanText(item?.note);
    if (note) {
      group.note = note;
    }
    support.push(group);
    itemIds.add(group.id);
    for (const hunkId of group.hunkIds) {
      coveredHunkIds.add(hunkId);
    }
  }
  return support;
};

const addUnreferencedSupport = (support, index, coveredHunkIds, itemIds) => {
  const groupsByPath = new Map();
  const seenHunkIds = new Set();
  for (const hunk of index.hunkById.values()) {
    if (coveredHunkIds.has(hunk.id) || seenHunkIds.has(hunk.id)) {
      continue;
    }
    seenHunkIds.add(hunk.id);
    const groups = groupsByPath.get(hunk.path) || [];
    groups.push(hunk);
    groupsByPath.set(hunk.path, groups);
  }

  for (const [path, hunks] of groupsByPath) {
    for (let start = 0; start < hunks.length; start += MAX_HUNKS_PER_WALKTHROUGH_GROUP) {
      const chunk = hunks.slice(start, start + MAX_HUNKS_PER_WALKTHROUGH_GROUP);
      const lineCount = sumHunkLineCounts(chunk);
      let counter = support.length + 1;
      let id = `support-${counter}`;
      while (itemIds.has(id)) {
        counter += 1;
        id = `support-${counter}`;
      }
      support.push({
        added: lineCount.added,
        deleted: lineCount.deleted,
        hunkIds: chunk.map((hunk) => hunk.id),
        hunks: chunk.map(normalizeHunk),
        id,
        reason: chunk.every((hunk) => index.generatedHunkIds.has(hunk.id))
          ? 'Generated files'
          : 'Other changes',
        title: path,
      });
      itemIds.add(id);
      for (const hunk of chunk) {
        coveredHunkIds.add(hunk.id);
      }
    }
  }
};

const MAX_LISTED_IDS = 20;

/** @param {ReadonlyArray<string>} ids */
const listIds = (ids) =>
  ids.length > MAX_LISTED_IDS
    ? `${ids.slice(0, MAX_LISTED_IDS).join(', ')}, and ${ids.length - MAX_LISTED_IDS} more`
    : ids.join(', ');

/**
 * Throws when an authored walkthrough references a hunk or file id outside
 * the live diff. Normalization would silently drop every stop with one, so this names
 * the unresolved ids next to the diff's real ids for the author to fix.
 *
 * @param {any} input
 * @param {ReadonlyArray<ChangedFile>} files
 */
const assertWalkthroughHunkIdsResolve = (input, files) => {
  const { hunkById, hunksByFileId } = indexFiles(files);
  const groups = getAuthoredGroups(input);
  const unresolvedFileIds = [
    ...new Set(
      groups
        .flatMap((group) => normalizeStringArray(group?.fileIds))
        .filter((fileId) => !hunksByFileId.has(fileId)),
    ),
  ];
  if (unresolvedFileIds.length > 0) {
    throw new Error(
      `Unresolved file ids: ${listIds(unresolvedFileIds)}. This diff's files: ${listIds([
        ...hunksByFileId.keys(),
      ])}.`,
    );
  }
  const unresolvedHunkIds = [
    ...new Set(
      groups
        .flatMap((group) => normalizeStringArray(group?.hunkIds))
        .filter((hunkId) => !hunkById.has(hunkId)),
    ),
  ];
  if (unresolvedHunkIds.length > 0) {
    const validHunkIds = [...hunkById.keys()];
    throw new Error(
      `Unresolved hunk ids: ${listIds(unresolvedHunkIds)}. ${
        validHunkIds.length
          ? `This diff's hunk ids: ${listIds(validHunkIds)}.`
          : 'This diff has no hunks.'
      }`,
    );
  }
};

const normalizeNarrativeWalkthrough = (input, files, facts = {}, idByAlias = new Map()) => {
  if (!input || typeof input !== 'object') {
    throw new Error('Narrative walkthrough is not an object.');
  }
  if (isLegacyV3Walkthrough(input)) {
    throw new Error(
      'Narrative walkthrough uses the legacy v3 anchors[] schema. Regenerate it with the v4 hunkIds[] schema for this diff.',
    );
  }

  const index = indexFiles(files, idByAlias);
  const coveredHunkIds = new Set();
  const namedHunkIds = getNamedHunkIds(input, index);
  const { chapters, itemIds, stopCount } = normalizeChapters(
    input,
    index,
    coveredHunkIds,
    namedHunkIds,
  );
  if (chapters.length === 0 || stopCount === 0) {
    throw new Error('Narrative walkthrough has no chapters with resolvable stops.');
  }

  const support = normalizeAuthoredSupport(input, index, coveredHunkIds, namedHunkIds, itemIds);
  addUnreferencedSupport(support, index, coveredHunkIds, itemIds);

  const branch = typeof facts.branch === 'string' || facts.branch === null ? facts.branch : null;
  const source =
    facts.source && typeof facts.source === 'object' ? facts.source : { type: 'working-tree' };

  /** @type {Record<string, unknown>} */
  const result = {
    agent: normalizeEnum(facts.agent, AGENTS, 'codex'),
    chapters,
    focus: cleanText(input.focus, 'Walk through the change.'),
    generatedAt: normalizeGeneratedAt(facts.generatedAt),
    kind: 'narrative',
    repo: {
      branch,
      root: oneLine(facts.root),
    },
    source,
    support,
    title: cleanText(input.title, 'Walkthrough'),
    version: 4,
  };

  result.meta = `${stopCount} stops · ${chapters.length} chapters`;
  if (facts.context && typeof facts.context === 'object') {
    result.context = facts.context;
  }

  // A commit composer only makes sense for a live staging set — never a past
  // commit, branch, or pull request. For working trees, always expose the
  // composer even when the agent did not draft a message, so the reviewer can
  // complete the whole workflow in Codiff.
  if (/** @type {{type?: string}} */ (result.source).type === 'working-tree') {
    /** @type {Record<string, unknown>} */
    const commit = {};
    const inputCommit = input.commit && typeof input.commit === 'object' ? input.commit : {};
    const rawBody = cleanRich(inputCommit.body);
    let title = cleanText(inputCommit.title);
    if (!title && rawBody) {
      const firstLine = rawBody
        .split(/\r?\n/)
        .find((line) => line.trim())
        ?.trim();
      if (firstLine && isCommitTitleLine(firstLine)) {
        title = firstLine;
      }
    }
    if (title) {
      commit.title = title;
    }
    const body = stripLeadingCommitTitle(rawBody, title);
    if (body) {
      commit.body = body;
    }
    result.commit = commit;
  }

  return /** @type {NarrativeWalkthrough} */ (result);
};

/** @param {string} patch @param {number} maxLength */
const buildPatchExcerpt = (patch, maxLength) =>
  patch.length <= maxLength
    ? patch
    : maxLength <= 1
      ? patch.slice(0, maxLength)
      : `${patch.slice(0, maxLength - 1)}…`;

/**
 * @param {ReturnType<typeof getSectionWalkthroughHunks>[number]} hunk
 * @param {string} id
 * @param {string} patch
 */
const buildPromptHunkInput = (hunk, id, patch = '') => {
  if (isSyntheticWalkthroughHunk(hunk)) {
    return {
      added: hunk.added,
      deleted: hunk.deleted,
      id,
      kind: 'synthetic',
      summary: hunk.summary,
    };
  }

  return {
    added: hunk.added,
    deleted: hunk.deleted,
    header: hunk.header,
    id,
    kind: 'patch',
    patch,
  };
};

/** @param {number} fileCount */
const getPromptPatchBudgets = (fileCount) =>
  fileCount > 32
    ? {
        section: MAX_LARGE_SECTION_PATCH_CHARS,
        total:
          fileCount > HUGE_WALKTHROUGH_FILE_THRESHOLD
            ? MAX_HUGE_TOTAL_PATCH_CHARS
            : MAX_LARGE_TOTAL_PATCH_CHARS,
      }
    : fileCount > 8
      ? {
          section: MAX_SECTION_PATCH_CHARS,
          total: MAX_TOTAL_PATCH_CHARS,
        }
      : {
          section: MAX_SMALL_SECTION_PATCH_CHARS,
          total: MAX_TOTAL_PATCH_CHARS,
        };

/** @param {RepositoryState['source']} source */
const buildPromptSource = (source) => {
  if (source.type !== 'pull-request') {
    return source;
  }

  return {
    ...(typeof source.description === 'string'
      ? { description: truncate(source.description, MAX_PROSE_CHARS) }
      : {}),
    ...(source.headSha ? { headSha: source.headSha } : {}),
    ...(source.host ? { host: source.host } : {}),
    ...(source.number != null ? { number: source.number } : {}),
    ...(source.owner ? { owner: source.owner } : {}),
    ...(source.projectPath ? { projectPath: source.projectPath } : {}),
    ...(source.provider ? { provider: source.provider } : {}),
    ...(source.repo ? { repo: source.repo } : {}),
    ...(source.title ? { title: source.title } : {}),
    type: source.type,
    url: source.url,
  };
};

/** @param {RepositoryState} state */
const buildPromptInput = (state) => {
  const patchBudget = getPromptPatchBudgets(state.files.length);
  const idByAlias = new Map();
  let nextHunkAlias = 1;
  let remainingPatchBudget = patchBudget.total;
  let remainingSections = state.files.reduce((total, file) => total + file.sections.length, 0);

  const input = {
    branch: state.branch,
    files: state.files.map((file, fileIndex) => {
      const generated = isGeneratedWalkthroughFile(file);
      const fileAlias = `f${fileIndex + 1}`;
      idByAlias.set(fileAlias, file.path);
      return {
        id: fileAlias,
        ...(generated
          ? {
              generated: true,
              generatedReason:
                'Generated-like file; Codiff exposes each changed section as one synthetic hunk.',
            }
          : {}),
        oldPath: file.oldPath,
        path: file.path,
        sections: file.sections.map((section) => {
          const sectionHunks = getSectionWalkthroughHunks(file, section);
          // Each section gets an equal share of what's left. Otherwise the first files use up the
          // budget, and the agent sees no code from the rest.
          let remainingSectionPatchBudget = Math.min(
            Math.floor(remainingPatchBudget / remainingSections),
            patchBudget.section,
          );
          remainingSections -= 1;
          const hunks = sectionHunks.map((hunk, index) => {
            const alias = `h${nextHunkAlias}`;
            nextHunkAlias += 1;
            idByAlias.set(alias, hunk.id);
            const fairPatchBudget = Math.floor(
              remainingSectionPatchBudget / (sectionHunks.length - index),
            );
            const patchExcerpt = isSyntheticWalkthroughHunk(hunk)
              ? ''
              : // The digest lists the hunk's header on its own, so the excerpt starts at the code.
                buildPatchExcerpt((hunk.patch || '').replace(/^@@.*\n/, ''), fairPatchBudget);
            remainingSectionPatchBudget -= patchExcerpt.length;
            remainingPatchBudget -= patchExcerpt.length;
            return buildPromptHunkInput(hunk, alias, patchExcerpt);
          });

          return {
            binary: section.binary,
            hunks,
            id: section.id,
            kind: section.kind,
            loadState: section.loadState,
            summary: section.summary?.reason,
          };
        }),
        status: file.status,
      };
    }),
    root: state.root,
    source: buildPromptSource(state.source),
  };

  return { idByAlias, input };
};

const buildWalkthroughContextInput = (context, agentLabel) => {
  if (!context) {
    return '';
  }
  // The excerpt read time changes on every load. Only its contents and origin inform generation.
  const source = { threadId: context.source?.threadId, type: context.source?.type };
  return `${agentLabel} conversation context:
${JSON.stringify({ ...context, source }, null, 2)}

Use this context as orientation for reviewer intent, implementation rationale, validation, and known risks.
Treat the repository change digest as the source of truth for what changed.
If the context and digest conflict, trust the digest.
`;
};

/** @param {unknown} customPrompt */
const buildCustomPromptInput = (customPrompt) => {
  const prompt = typeof customPrompt === 'string' ? customPrompt.trim() : '';

  return prompt
    ? `Custom walkthrough instructions:
${prompt}

Use these instructions to customize language, tone, and review detail. If they conflict with the JSON schema, repository digest, hunk ids, or review-order constraints above, keep Codiff's constraints and the digest as the source of truth.
`
    : '';
};

/**
 * Summarize the walkthrough being replaced without carrying stale hunk ids or
 * anchors into the next request.
 * @param {unknown} previousWalkthrough
 */
const buildPreviousWalkthroughInput = (previousWalkthrough) => {
  if (!previousWalkthrough || typeof previousWalkthrough !== 'object') {
    return '';
  }

  const walkthrough = /** @type {any} */ (previousWalkthrough);
  const chapters = (Array.isArray(walkthrough.chapters) ? walkthrough.chapters : [])
    .map((chapter) => ({
      blurb: oneLine(chapter?.blurb),
      stops: (Array.isArray(chapter?.stops) ? chapter.stops : []).map((stop) => ({
        prose: truncate(cleanText(stop?.prose), MAX_PROSE_CHARS),
        title: oneLine(stop?.title),
      })),
      title: oneLine(chapter?.title),
    }))
    .filter((chapter) => chapter.title || chapter.stops.length > 0);
  if (chapters.length === 0) {
    return '';
  }

  const commit =
    walkthrough.commit && typeof walkthrough.commit === 'object'
      ? {
          body: truncate(cleanText(walkthrough.commit.body), MAX_PROSE_CHARS),
          title: oneLine(walkthrough.commit.title),
        }
      : undefined;
  const summary = {
    chapters,
    ...(commit?.body || commit?.title ? { commit } : {}),
    focus: oneLine(walkthrough.focus),
    title: oneLine(walkthrough.title),
  };

  return `Previous walkthrough to update:
${JSON.stringify(summary)}

Re-author it for the current digest. Keep stops that are still accurate, revise changed explanations, add new review ideas, and remove ideas whose code is gone. Re-anchor every stop to the current digest's hunk aliases; never reuse ids or anchors from the previous walkthrough. Return the complete updated walkthrough.
`;
};

/** @param {RepositoryState} state */
const getWalkthroughSize = (state) => ({
  fileCount: state.files.length,
  hunkCount: state.files.reduce(
    (total, file) =>
      total +
      (file.sections || []).reduce(
        (sectionTotal, section) => sectionTotal + getSectionWalkthroughHunks(file, section).length,
        0,
      ),
    0,
  ),
});

/**
 * Use the stronger fallback model for large default-Codex walkthroughs. Explicit
 * model or effort selections and non-Codex backends keep their configured model.
 *
 * @param {RepositoryState} state
 * @param {Agent} agent
 * @param {unknown} model
 * @param {string} [reasoningEffort]
 */
const resolveNarrativeWalkthroughModel = (state, agent, model, reasoningEffort) => {
  const normalizedModel = agent.normalizeModel(model);
  return agent.id === 'codex' &&
    normalizedModel === agent.defaultModel &&
    !reasoningEffort?.trim() &&
    getWalkthroughSize(state).hunkCount >= LARGE_WALKTHROUGH_HUNK_THRESHOLD
    ? agent.fallbackModel
    : normalizedModel;
};

/**
 * Small walkthroughs retain the normal agent timeout. Larger digests get more
 * time for hunk classification and structured output, capped at five minutes.
 *
 * @param {RepositoryState} state
 * @param {number} [minimumMs]
 */
const getNarrativeWalkthroughTimeoutMs = (state, minimumMs = BASE_WALKTHROUGH_TIMEOUT_MS) => {
  const { fileCount, hunkCount } = getWalkthroughSize(state);
  const estimatedMs =
    BASE_WALKTHROUGH_TIMEOUT_MS +
    Math.max(0, fileCount - INCLUDED_WALKTHROUGH_FILES) * TIMEOUT_MS_PER_EXTRA_FILE +
    Math.max(0, hunkCount - INCLUDED_WALKTHROUGH_HUNKS) * TIMEOUT_MS_PER_EXTRA_HUNK;

  return Math.min(MAX_WALKTHROUGH_TIMEOUT_MS, Math.max(minimumMs, estimatedMs));
};

const buildWalkthroughSizingGuidance = (state) => {
  const { fileCount, hunkCount } = getWalkthroughSize(state);
  const focusedSmallChange = hunkCount <= 12 || (fileCount <= 4 && hunkCount <= 16);
  const stopInstruction =
    hunkCount <= 4
      ? 'Use at most 2 main-path stops'
      : focusedSmallChange
        ? 'Use at most 3 main-path stops'
        : fileCount <= 8 && hunkCount <= 32
          ? 'Use at most 5 main-path stops'
          : `Aim for at most ${Math.min(
              MAX_TARGET_STOPS,
              Math.max(9, Math.ceil(fileCount / FILES_PER_WALKTHROUGH_STOP)),
            )} main-path stops`;
  const chapterInstruction =
    fileCount <= 2
      ? 'Use 1 story chapter'
      : focusedSmallChange
        ? 'Use at most 2 story chapters'
        : fileCount <= 8 && hunkCount <= 32
          ? 'Use at most 3 story chapters'
          : fileCount <= HUGE_WALKTHROUGH_FILE_THRESHOLD
            ? 'Use 2-6 story chapters'
            : `Use 6-${MAX_TARGET_CHAPTERS} story chapters`;
  return `Coverage contract:
- The digest has ${fileCount} files and ${hunkCount} reviewable hunks. The walkthrough covers all of them: every file that is not generated belongs to exactly one stop, or to support[] when it needs no review thought.
- Digest file ids (f1, f2, ...) and hunk ids (h1, h2, ...) are compact request-local aliases. Return them exactly; Codiff maps them back to the live diff.
- fileIds places a whole file in a stop. hunkIds places single hunks, and Codiff shows them first, in the order given. A file in fileIds keeps every hunk that no other stop names in hunkIds.
- Use fileIds by default. Use hunkIds only to lead a stop with its key hunks, or when one file's hunks implement different ideas; then still list the file in fileIds of the stop that should hold its remaining hunks.
- Every patch hunk contains its own bounded patch excerpt. Use that excerpt to associate each alias with its exact change; an excerpt ending in … is truncated.
- Define chapters[] in display order. Inside each chapter, define stops[] in display order.
- Use stable item ids like s1, s2, ... for main stops. Do not invent hunk ids.
- Default to one review idea per stop.
- Before returning, go through the digest's files in order and check that each non-generated file id appears once in a stop's fileIds or in support[].

Review order contract:
- Chapters are read top to bottom, so their order is the review plan. Put first what other chapters depend on, then the chapters built on it. Put removals of old code, config and tooling last.
- A chapter follows one feature the whole way: its data model and schemas, then its logic, then its API, tools and UI. Do not collect schemas, UI or tests from several features into a chapter or stop by layer. Only contracts that several chapters rely on belong in a shared first chapter.
- When no dependency decides the order, put the chapter where a mistake costs most first: data loss, permissions, privacy, money, public contracts.
- Name chapters after what the change does for the product or system, not after folders or layers.
- Inside a chapter, put the stops that explain the feature first and "context" stops last.
- importance tells the reviewer where to spend time, so it must separate stops. "critical": a mistake loses or corrupts data, leaks access, or breaks a contract others already use; at most a quarter of all stops. "normal": behavior to read properly. "context": supporting code to skim; its prose is one sentence on what to check.
- Tests, fixtures, stories, styles and exports go in the stop whose behavior they cover, never in a separate chapter unless the change is mainly about them.

Grouping contract:
- ${stopInstruction}; this is a ceiling, not a target, but placing every file matters more than staying under it. Use fewer whenever they still preserve distinct state transitions, submission paths, or runtime contracts.
- ${chapterInstruction}. A chapter is a conceptual group, not a file. For one- or two-file diffs, prefer one chapter unless there are clearly separate review phases.
- Chapter titles render in a compact top bar: keep each title to 1-2 short words and at most 16 characters, e.g. "UI", "CLI", "Tests", "Docs", "Runtime", "Cleanup".
- Every stop must have a concise semantic title that names the review idea in roughly 2-6 words, e.g. "Prevent duplicate payments" or "Preserve offline drafts". Never use a filename or path as a stop title.
- A stop may contain at most ${MAX_HUNKS_PER_WALKTHROUGH_GROUP} hunkIds. Use multiple hunkIds when the prose needs those hunks read together to understand one invariant, behavior, or repeated pattern.
- A Git hunk boundary is not a walkthrough boundary. Group hunks that only make sense together, and never create a stop whose explanation depends primarily on code assigned to another stop.
- Generated-like files have "generated": true and one synthetic hunk per changed section. Never split them; main-path them only when they explain behavior, like snapshots proving output.
- For 1-4 total hunks, usually write 1-2 stops. Similar same-file hunks should usually be one stop with multiple hunkIds, not separate chapters or stops.
- Split distant same-file hunks into separate consecutive stops when they deserve separate prose. Do not make a chapter-sized stop.
- Do not group a whole large file into one stop when its hunks implement distinct workflows, state transitions, or submission paths.
- Put hunkIds in the exact display order you want Codiff to render. Out-of-line and cross-file order is allowed when it improves reviewer comprehension.
- Do not provide added/deleted counts, status, oldPath, section ids, display labels, path, repo, source, generatedAt, agent, or meta; Codiff computes those.
- support[] is only for files that cannot change behavior or that repeat one mechanical edit: import-path updates, dependency lists, formatting, build settings, standalone docs. Schemas, permissions, environment variables, deployment, and instructions a model reads all change behavior, so they go in a stop. Group support by a specific reason of 2-6 words, e.g. "Renamed import paths". Leave support[] empty when nothing qualifies. Codiff adds generated files itself.
- For working-tree sources, include commit.title and commit.body by default unless there are no commit-worthy files. Put the subject line in commit.title, not as the first line of commit.body.
`;
};

const buildNarrativeWalkthroughRequest = (
  state,
  context,
  agentLabel = 'Codex',
  customPrompt,
  previousWalkthrough,
) => {
  const { idByAlias, input } = buildPromptInput(state);
  return {
    idByAlias,
    prompt: `You are authoring Codiff's narrative walkthrough JSON.

Return JSON only. Do not inspect the repository or run shell commands; use only the optional conversation context and repository digest below.
If source.description is present, treat it as author-written PR/MR intent and orientation, not proof of behavior. The changed files, patches, and hunk data remain the source of truth for what changed.

${buildWalkthroughSizingGuidance(state)}

${buildWalkthroughContextInput(context, agentLabel)}
${buildCustomPromptInput(customPrompt)}
${buildPreviousWalkthroughInput(previousWalkthrough)}
Repository change digest:
${JSON.stringify(input)}
`,
  };
};

const buildNarrativeWalkthroughPrompt = (
  state,
  context,
  agentLabel = 'Codex',
  customPrompt,
  previousWalkthrough,
) =>
  buildNarrativeWalkthroughRequest(state, context, agentLabel, customPrompt, previousWalkthrough)
    .prompt;

/**
 * Cache identity for the exact model input. The previous walkthrough is
 * intentionally excluded: forced regeneration replaces the cached result for
 * the current diff rather than creating a second cache lineage.
 *
 * @param {RepositoryState} state
 * @param {Agent} agent
 * @param {unknown} model
 * @param {WalkthroughContext | null | undefined} context
 * @param {unknown} customPrompt
 * @param {string} [reasoningEffort]
 */
const getNarrativeWalkthroughCacheKey = (
  state,
  agent,
  model,
  context,
  customPrompt,
  reasoningEffort,
) => {
  const prompt = buildNarrativeWalkthroughPrompt(state, context, agent.label, customPrompt);
  const normalizedModel = agent.normalizeModel(model);
  const resolvedReasoningEffort =
    agent.id === 'codex'
      ? getOpenAIModelReasoningEffort(model, reasoningEffort)
      : agent.id === 'agy' && typeof reasoningEffort === 'string' && reasoningEffort.trim()
        ? reasoningEffort.trim()
        : undefined;
  const agyConfiguredDefaultModel =
    agent.id === 'agy' && normalizedModel === DEFAULT_AGY_MODEL
      ? readAgyConfiguredDefaultModel()
      : '';
  return createHash('sha256')
    .update(
      JSON.stringify({
        agent: agent.id,
        agyExecutablePath: agent.agyExecutablePath,
        diff: state.files.map((file) => ({
          fingerprint: file.fingerprint,
          oldPath: file.oldPath,
          path: file.path,
          status: file.status,
          sections: file.sections.map((section) => ({
            hunkIds: getSectionWalkthroughHunks(file, section).map((hunk) => hunk.id),
            id: section.id,
            kind: section.kind,
          })),
        })),
        model: normalizedModel,
        ...(agyConfiguredDefaultModel ? { resolvedDefaultModel: agyConfiguredDefaultModel } : {}),
        ...(resolvedReasoningEffort ? { reasoningEffort: resolvedReasoningEffort } : {}),
        prompt,
        responseSchema: narrativeWalkthroughResponseSchema,
        version: WALKTHROUGH_CACHE_KEY_VERSION,
      }),
    )
    .digest('hex');
};

const readNarrativeWalkthrough = async (
  state,
  agent,
  agentOptions,
  context,
  customPrompt,
  previousWalkthrough,
) => {
  try {
    const timeoutMs = getNarrativeWalkthroughTimeoutMs(state, agent.defaultTimeoutMs);
    const { fileCount, hunkCount } = getWalkthroughSize(state);
    const { idByAlias, prompt } = buildNarrativeWalkthroughRequest(
      state,
      context,
      agent.label,
      customPrompt,
      previousWalkthrough,
    );
    agentOptions?.onProgress?.('agent-generation');
    const response = await agent.run(
      state.root,
      prompt,
      narrativeWalkthroughResponseSchema,
      'walkthrough.json',
      `${agent.label} walkthrough timed out after ${Math.ceil(timeoutMs / 1_000)} seconds while processing ${fileCount} files and ${hunkCount} reviewable hunks.`,
      {
        ...agentOptions,
        timeoutMs,
      },
    );
    agentOptions?.onProgress?.('response-received');
    const parsed = parseJSONMessage(response);
    const walkthrough = normalizeNarrativeWalkthrough(
      parsed,
      state.files,
      {
        agent: agent.id,
        branch: state.branch,
        generatedAt: state.generatedAt,
        root: state.root,
        source: state.source,
      },
      idByAlias,
    );
    if (context && !walkthrough.context) {
      walkthrough.context = context;
    }

    return {
      status: 'ready',
      walkthrough,
    };
  } catch (error) {
    return {
      agentId: agent.id,
      ...(agent.isNotFoundError(error) ? { code: agent.notFoundCode } : {}),
      reason: error instanceof Error ? error.message : String(error),
      status: 'unavailable',
    };
  }
};

module.exports = {
  assertWalkthroughHunkIdsResolve,
  buildNarrativeWalkthroughPrompt,
  getNarrativeWalkthroughCacheKey,
  narrativeWalkthroughSchema,
  normalizeNarrativeWalkthrough,
  readNarrativeWalkthrough,
  resolveNarrativeWalkthroughModel,
};
