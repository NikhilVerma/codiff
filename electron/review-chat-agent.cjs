// @ts-check

/**
 * The review chat talks to a full coding agent, which can read files, run
 * commands and edit code.
 *
 * An agent's command-line tool draws its own interactive screen, and an app
 * can't drive that screen. With the Agent Client Protocol (ACP), the agent
 * runs as a child process without a screen, and the app exchanges JSON
 * messages with the agent over the process's stdin and stdout.
 *
 * This file starts that process for a review and sends it the reviewer's
 * messages. It passes the agent's reports to the window unchanged, because the
 * window decides how they look.
 *
 * The agent keeps the conversation in its own session. A later launch
 * continues the same conversation by giving the agent that session's id.
 */

const { spawn } = require('node:child_process');
const { dirname, join } = require('node:path');
const { Readable, Writable } = require('node:stream');
const { getCommandEnvironment } = require('./login-shell-environment.cjs');
const { getOpenCodeCommand } = require('./opencode.cjs');

/**
 * @typedef {import('../core/types.ts').ReviewChatPromptRequest} ReviewChatPromptRequest
 * @typedef {import('../core/types.ts').ReviewChatEvent} ReviewChatEvent
 * @typedef {import('./agent.cjs').Agent} Agent
 * @typedef {{
 *   child: import('node:child_process').ChildProcess;
 *   close: () => void;
 *   context: any;
 *   pendingPermissions: Map<string, (optionId: string | null) => void>;
 *   sessionId: string;
 * }} ChatConnection
 */

/**
 * Claude Code and Codex speak ACP through an adapter package. The adapter is a
 * Node script, and it runs on the app's own Node runtime.
 */
const ACP_ADAPTER_PACKAGES = /** @type {const} */ ({
  claude: '@agentclientprotocol/claude-agent-acp',
  codex: '@agentclientprotocol/codex-acp',
});

/**
 * `getAcpCommand` returns the command that starts an agent as an ACP process.
 *
 * Claude Code and Codex start through their adapter. OpenCode has ACP built in.
 *
 * @param {Agent} agent
 * @returns {{args: Array<string>; command: string; env?: Record<string, string>}}
 */
const getAcpCommand = (agent) => {
  if (agent.id === 'claude' || agent.id === 'codex') {
    const adapterRoot = dirname(require.resolve(`${ACP_ADAPTER_PACKAGES[agent.id]}/package.json`));
    return {
      args: [join(adapterRoot, 'dist', 'index.js')],
      command: process.execPath,
      // Makes the Electron binary behave as plain Node for this child.
      env: { ELECTRON_RUN_AS_NODE: '1' },
    };
  }
  if (agent.id === 'opencode') {
    return { args: ['acp'], command: getOpenCodeCommand() };
  }
  // User-facing: shown in the chat when the chosen agent can't be used for it.
  throw new Error(
    `Chat doesn't work with ${agent.label} yet. Switch the agent to Claude Code, Codex or OpenCode in the settings.`,
  );
};

/**
 * `createReviewChatAgents` holds the running agents. Each window has one agent
 * for each review it chats about, so two reviews never share a conversation.
 *
 * @param {(webContentsId: number, event: ReviewChatEvent) => void} sendEvent
 */
const createReviewChatAgents = (sendEvent) => {
  /** @type {Map<string, Promise<ChatConnection>>} */
  const connections = new Map();
  /** @param {number} webContentsId @param {string} reviewKey */
  const getConnectionKey = (webContentsId, reviewKey) => `${webContentsId}\0${reviewKey}`;

  /**
   * `connect` starts the agent process and opens its session.
   *
   * It opens the saved session when the request names one and the agent still
   * has it. Otherwise it opens a new session.
   *
   * @param {number} webContentsId
   * @param {Agent} agent
   * @param {ReviewChatPromptRequest} request
   * @returns {Promise<ChatConnection>}
   */
  const connect = async (webContentsId, agent, request) => {
    const { client, methods, ndJsonStream } = await import('@agentclientprotocol/sdk');
    const { args, command, env } = getAcpCommand(agent);
    const child = spawn(command, args, {
      cwd: request.root,
      env: { ...(await getCommandEnvironment({ includeLoginShellPath: true })), ...env },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const stream = ndJsonStream(
      /** @type {WritableStream<Uint8Array>} */ (Writable.toWeb(child.stdin)),
      /** @type {ReadableStream<Uint8Array>} */ (Readable.toWeb(child.stdout)),
    );
    /** @type {ChatConnection['pendingPermissions']} */
    const pendingPermissions = new Map();
    // While a saved session is loading, the agent replays its old messages. The
    // window already shows them from its own saved copy, so they are dropped.
    let replaying = false;

    const app = client({ name: 'codiff' })
      .onNotification(methods.client.session.update, ({ params }) => {
        if (!replaying) {
          sendEvent(webContentsId, {
            reviewKey: request.reviewKey,
            type: 'update',
            update: params.update,
          });
        }
      })
      .onRequest(methods.client.session.requestPermission, ({ params }) => {
        const toolCallId = params.toolCall.toolCallId;
        sendEvent(webContentsId, {
          options: params.options,
          reviewKey: request.reviewKey,
          toolCall: params.toolCall,
          type: 'permission',
        });
        return new Promise((resolve) => {
          pendingPermissions.set(toolCallId, (optionId) => {
            pendingPermissions.delete(toolCallId);
            resolve({
              outcome: optionId ? { optionId, outcome: 'selected' } : { outcome: 'cancelled' },
            });
          });
        });
      });

    return new Promise((resolve, reject) => {
      /** @type {() => void} */
      let close = () => {};
      const closed = new Promise((finish) => {
        close = () => finish(undefined);
      });
      child.once('error', reject);
      child.once('exit', () => {
        connections.delete(getConnectionKey(webContentsId, request.reviewKey));
        close();
      });

      app
        .connectWith(stream, async (context) => {
          const initialized = await context.request(methods.agent.initialize, {
            clientCapabilities: {},
            protocolVersion: 1,
          });
          const session = { cwd: request.root, mcpServers: [] };
          let sessionId = request.sessionId;
          if (sessionId && initialized.agentCapabilities?.loadSession) {
            replaying = true;
            try {
              await context.request(methods.agent.session.load, { ...session, sessionId });
            } catch {
              // The agent no longer has that session, so the conversation starts fresh.
              sessionId = undefined;
            }
            replaying = false;
          } else {
            sessionId = undefined;
          }
          sessionId ??= (await context.request(methods.agent.session.new, session)).sessionId;

          resolve({ child, close, context, pendingPermissions, sessionId });
          // The connection lives until the window or the agent closes it.
          await closed;
        })
        .catch(reject)
        .finally(() => child.kill());
    });
  };

  return {
    /** `answerPermission` tells the agent whether a tool may run. A null option means the reviewer dismissed the question. */
    answerPermission: async (
      /** @type {number} */ webContentsId,
      /** @type {{optionId: string | null; reviewKey: string; toolCallId: string}} */ answer,
    ) => {
      const connection = await connections.get(getConnectionKey(webContentsId, answer.reviewKey));
      connection?.pendingPermissions.get(answer.toolCallId)?.(answer.optionId);
    },

    /** `cancel` stops the reply the agent is writing. The agent then ends its turn with the reason `cancelled`. */
    cancel: async (/** @type {number} */ webContentsId, /** @type {string} */ reviewKey) => {
      const connection = await connections.get(getConnectionKey(webContentsId, reviewKey));
      if (!connection) {
        return;
      }
      for (const answer of connection.pendingPermissions.values()) {
        answer(null);
      }
      const { methods } = await import('@agentclientprotocol/sdk');
      await connection.context.notify(methods.agent.session.cancel, {
        sessionId: connection.sessionId,
      });
    },

    /** `closeWindow` ends every agent a window started. The app calls it when the window closes. */
    closeWindow: (/** @type {number} */ webContentsId) => {
      for (const [key, connection] of connections) {
        if (key.startsWith(`${webContentsId}\0`)) {
          connections.delete(key);
          void connection.then(({ close }) => close()).catch(() => {});
        }
      }
    },

    /**
     * `prompt` sends one message to the review's agent, and resolves when the
     * agent's turn ends. The window receives the agent's words and tool calls
     * as events while the turn runs.
     *
     * @param {number} webContentsId
     * @param {Agent} agent
     * @param {ReviewChatPromptRequest} request
     */
    prompt: async (webContentsId, agent, request) => {
      const key = getConnectionKey(webContentsId, request.reviewKey);
      let connecting = connections.get(key);
      if (!connecting) {
        connecting = connect(webContentsId, agent, request);
        connections.set(key, connecting);
        connecting.catch(() => connections.delete(key));
      }
      const connection = await connecting;
      const { methods } = await import('@agentclientprotocol/sdk');
      const result = await connection.context.request(methods.agent.session.prompt, {
        prompt: request.prompt,
        sessionId: connection.sessionId,
      });
      return { sessionId: connection.sessionId, stopReason: result.stopReason };
    },
  };
};

module.exports = { createReviewChatAgents, getAcpCommand };
