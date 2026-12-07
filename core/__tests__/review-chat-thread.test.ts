import { expect, test } from 'vite-plus/test';
import { toThreadMessage } from '../lib/review-chat-thread.ts';

test('a tool call waiting for permission carries the agent’s options, and a finished one has a result', () => {
  const message = toThreadMessage({
    agentId: 'claude',
    id: 'm1',
    parts: [
      {
        locations: [],
        permissionOptions: [{ kind: 'allow_once', name: 'Allow', optionId: 'allow' }],
        status: 'pending',
        title: 'Write a.ts',
        toolCallId: 't1',
        type: 'tool',
      },
      { locations: [], status: 'failed', title: 'Run tests', toolCallId: 't2', type: 'tool' },
    ],
    role: 'assistant',
    status: 'streaming',
  });

  expect(message.status).toEqual({ type: 'running' });
  expect(message.content).toMatchObject([
    { approval: { id: 't1', options: [{ id: 'allow', kind: 'allow-once', label: 'Allow' }] } },
    { isError: true, result: 'failed' },
  ]);
  expect(message.content[0]).not.toHaveProperty('result');
});
