import { expect, test } from 'vite-plus/test';
import { applyReviewChatEvent, clearToolPermission } from '../lib/review-chat-messages.ts';
import type { ReviewChatEvent, ReviewChatPart } from '../types.ts';

const update = (fields: { [field: string]: unknown; sessionUpdate: string }): ReviewChatEvent => ({
  reviewKey: 'review',
  type: 'update',
  update: fields,
});

const fold = (events: ReadonlyArray<ReviewChatEvent>) =>
  events.reduce<ReadonlyArray<ReviewChatPart>>(applyReviewChatEvent, []);

test('a turn keeps text, thinking and tool calls in the order they happened', () => {
  const parts = fold([
    update({ content: { text: 'hm', type: 'text' }, sessionUpdate: 'agent_thought_chunk' }),
    update({ content: { text: 'Reading ', type: 'text' }, sessionUpdate: 'agent_message_chunk' }),
    update({ content: { text: 'the file.', type: 'text' }, sessionUpdate: 'agent_message_chunk' }),
    update({
      kind: 'read',
      sessionUpdate: 'tool_call',
      status: 'pending',
      title: 'Read a.ts',
      toolCallId: 't1',
    }),
    update({ content: { text: 'Done.', type: 'text' }, sessionUpdate: 'agent_message_chunk' }),
    // A later update names only what changed, and the rest of the tool call stays.
    update({
      locations: [{ line: 3, path: '/repo/a.ts' }],
      sessionUpdate: 'tool_call_update',
      status: 'completed',
      toolCallId: 't1',
    }),
    update({ sessionUpdate: 'usage_update' }),
  ]);

  expect(parts).toEqual([
    { text: 'hm', type: 'thought' },
    { text: 'Reading the file.', type: 'text' },
    {
      kind: 'read',
      locations: [{ line: 3, path: '/repo/a.ts' }],
      status: 'completed',
      title: 'Read a.ts',
      toolCallId: 't1',
      type: 'tool',
    },
    { text: 'Done.', type: 'text' },
  ]);
});

test('a permission question attaches to its tool call until it is answered', () => {
  const options = [{ kind: 'allow_once', name: 'Allow', optionId: 'allow' }];
  const asking = fold([
    update({ sessionUpdate: 'tool_call', title: 'Write a.ts', toolCallId: 't1' }),
    { options, reviewKey: 'review', toolCall: { toolCallId: 't1' }, type: 'permission' },
  ]);
  expect(asking).toMatchObject([{ permissionOptions: options, title: 'Write a.ts' }]);
  expect(clearToolPermission(asking, 't1')[0]).not.toHaveProperty('permissionOptions');
});
