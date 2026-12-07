import type { ThreadMessageLike } from '@assistant-ui/react';
import type { ReviewChatAnchor, ReviewChatMessage, ReviewChatPart } from '../types.ts';

type ToolPart = Extract<ReviewChatPart, { type: 'tool' }>;

/**
 * What a tool row draws. The chat components carry a tool call's details as
 * its arguments, so the row reads these back from there.
 */
export type ReviewChatToolDetails = Pick<ToolPart, 'locations' | 'status' | 'title'>;

/** What the chat components carry beside a message's text. */
export type ReviewChatMessageDetails = { anchor?: ReviewChatAnchor };

const MESSAGE_STATUS = {
  cancelled: { reason: 'cancelled', type: 'incomplete' },
  done: { reason: 'stop', type: 'complete' },
  error: { reason: 'error', type: 'incomplete' },
  streaming: { type: 'running' },
} as const;

const toToolCall = (tool: ToolPart) => {
  const details: ReviewChatToolDetails = {
    locations: tool.locations,
    status: tool.status,
    title: tool.title,
  };
  const hasEnded = tool.status === 'completed' || tool.status === 'failed';
  return {
    args: details,
    toolCallId: tool.toolCallId,
    toolName: tool.kind ?? 'other',
    type: 'tool-call' as const,
    // The components treat a tool call with no result as still running.
    ...(hasEnded ? { isError: tool.status === 'failed', result: tool.status } : {}),
    ...(tool.permissionOptions
      ? {
          approval: {
            // The agent asks one question per tool call, so the call's id names the question.
            id: tool.toolCallId,
            options: tool.permissionOptions.map((option) => ({
              id: option.optionId,
              // The agent writes `allow_once`, and the components expect `allow-once`.
              kind: option.kind.replaceAll('_', '-'),
              label: option.name,
            })),
          },
        }
      : {}),
  };
};

/**
 * The chat is drawn by a component library that has its own message shape.
 * `toThreadMessage` turns one of the review's messages into that shape, so the
 * store can keep the shape that is saved to disk.
 */
export const toThreadMessage = (message: ReviewChatMessage): ThreadMessageLike => {
  if (message.role === 'user') {
    const details: ReviewChatMessageDetails = message.anchor ? { anchor: message.anchor } : {};
    return {
      content: [{ text: message.text, type: 'text' }],
      id: message.id,
      metadata: { custom: details },
      role: 'user',
    };
  }

  return {
    content: message.parts.map((part) =>
      part.type === 'tool'
        ? toToolCall(part)
        : { text: part.text, type: part.type === 'thought' ? 'reasoning' : 'text' },
    ),
    id: message.id,
    role: 'assistant',
    status:
      message.status === 'error'
        ? { ...MESSAGE_STATUS.error, error: message.error ?? '' }
        : MESSAGE_STATUS[message.status],
  };
};
