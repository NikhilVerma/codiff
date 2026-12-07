/**
 * The agent reports its turn as a stream of small events: a few words of text,
 * a tool starting, a tool finishing. The chat shows a turn as ordered parts.
 * These helpers fold each event into the parts shown so far.
 */

import type { ReviewChatEvent, ReviewChatPart, ReviewChatToolLocation } from '../types.ts';

type ToolPart = Extract<ReviewChatPart, { type: 'tool' }>;

const TOOL_STATUSES = new Set(['completed', 'failed', 'in_progress', 'pending']);

/** Adds text to the part being written, or starts a new part when the kind of part changes. */
const appendText = (
  parts: ReadonlyArray<ReviewChatPart>,
  type: 'text' | 'thought',
  text: string,
): ReadonlyArray<ReviewChatPart> => {
  const last = parts.at(-1);
  return last?.type === type
    ? [...parts.slice(0, -1), { text: last.text + text, type }]
    : [...parts, { text, type }];
};

/** Reads the fields of a tool call the chat shows, leaving out any the agent didn't send this time. */
const readToolFields = (tool: { [field: string]: unknown }): Partial<ToolPart> => ({
  ...(typeof tool.kind === 'string' ? { kind: tool.kind } : {}),
  ...(Array.isArray(tool.locations)
    ? {
        locations: (tool.locations as ReadonlyArray<ReviewChatToolLocation>).map(
          ({ line, path }) => ({ ...(typeof line === 'number' ? { line } : {}), path }),
        ),
      }
    : {}),
  ...(typeof tool.status === 'string' && TOOL_STATUSES.has(tool.status)
    ? { status: tool.status as ToolPart['status'] }
    : {}),
  ...(typeof tool.title === 'string' ? { title: tool.title } : {}),
});

/** Updates the tool call with this id, or adds it when the agent mentions it for the first time. */
const upsertTool = (
  parts: ReadonlyArray<ReviewChatPart>,
  toolCallId: string,
  fields: Partial<ToolPart>,
): ReadonlyArray<ReviewChatPart> =>
  parts.some((part) => part.type === 'tool' && part.toolCallId === toolCallId)
    ? parts.map((part) =>
        part.type === 'tool' && part.toolCallId === toolCallId ? { ...part, ...fields } : part,
      )
    : [
        ...parts,
        { locations: [], status: 'pending', title: 'Tool', toolCallId, type: 'tool', ...fields },
      ];

/** `applyReviewChatEvent` returns the turn's parts after one more event from the agent. */
export const applyReviewChatEvent = (
  parts: ReadonlyArray<ReviewChatPart>,
  event: ReviewChatEvent,
): ReadonlyArray<ReviewChatPart> => {
  if (event.type === 'permission') {
    return upsertTool(parts, event.toolCall.toolCallId, {
      ...readToolFields(event.toolCall),
      permissionOptions: event.options,
    });
  }

  const { update } = event;
  const content = update.content as { text?: unknown; type?: unknown } | undefined;
  switch (update.sessionUpdate) {
    case 'agent_message_chunk':
    case 'agent_thought_chunk':
      return content?.type === 'text' && typeof content.text === 'string'
        ? appendText(
            parts,
            update.sessionUpdate === 'agent_message_chunk' ? 'text' : 'thought',
            content.text,
          )
        : parts;
    case 'tool_call':
    case 'tool_call_update':
      return typeof update.toolCallId === 'string'
        ? upsertTool(parts, update.toolCallId, readToolFields(update))
        : parts;
    default:
      // Usage counts, command lists and other reports the chat doesn't show.
      return parts;
  }
};

/** The reviewer answered a tool's permission question, so the tool call stops asking. */
export const clearToolPermission = (
  parts: ReadonlyArray<ReviewChatPart>,
  toolCallId: string,
): ReadonlyArray<ReviewChatPart> =>
  parts.map((part) => {
    if (part.type !== 'tool' || part.toolCallId !== toolCallId) {
      return part;
    }
    const { permissionOptions: _answered, ...rest } = part;
    return rest;
  });
