import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import type { CodiffAgentBackend } from '../../config/types.ts';
import { describeReview, describeReviewerFocus } from '../../lib/review-chat-context.ts';
import { applyReviewChatEvent, clearToolPermission } from '../../lib/review-chat-messages.ts';
import { getSourceKey } from '../../lib/source.ts';
import type {
  NarrativeWalkthrough,
  RepositoryState,
  ReviewChatAnchor,
  ReviewChatEvent,
  ReviewChatMessage,
  ReviewChatPart,
} from '../../types.ts';

type AgentMessage = Extract<ReviewChatMessage, { role: 'assistant' }>;

/**
 * What a message is sent against: the review on screen and where the reader
 * is in its walkthrough. The app knows these, and the chat tells the agent.
 */
export type ReviewChatContext = {
  agentId: CodiffAgentBackend;
  state: RepositoryState;
  walkthrough: NarrativeWalkthrough | null;
  /** The walkthrough stop on screen, so "this stop" in a message means something. */
  walkthroughStopId?: string;
};

export type ReviewChatStore = ReturnType<typeof createReviewChatStore>;

/** One review's conversation, and the agent session that remembers it. */
type ReviewChat = {
  agentId?: CodiffAgentBackend;
  /** The session the agent has already been told about the review in. A new session is told again. */
  introducedSessionId?: string;
  messages: ReadonlyArray<ReviewChatMessage>;
  sessionId?: string;
};

const emptyChat: ReviewChat = { messages: [] };

/** A review is a repository and what is being reviewed in it. Each has its own conversation. */
export const getReviewChatKey = (state: RepositoryState) =>
  `${state.root}\0${getSourceKey(state.source)}`;

/** Electron wraps an error from the main process in this prefix, which means nothing to a reader. */
const getErrorMessage = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).replace(
    /^Error invoking remote method '[^']+': Error: /,
    '',
  );

const isStreaming = (message: ReviewChatMessage | undefined): message is AgentMessage =>
  message?.role === 'assistant' && message.status === 'streaming';

/**
 * The review chat's conversations, one per review.
 *
 * The agent holds its own memory of a conversation in a session. This store
 * holds what the reviewer sees, builds it from the events the agent sends while
 * it works, and saves it after each turn so it is still there next launch.
 *
 * It sits outside React because a reply arrives in many small pieces. Only the
 * chat pane subscribes, so a growing reply redraws the pane and not the diff.
 */
const createReviewChatStore = () => {
  let chats: Readonly<Record<string, ReviewChat>> = {};
  const saved = new Map<string, Promise<void>>();
  const listeners = new Set<() => void>();

  const getChat = (reviewKey: string | null) =>
    (reviewKey != null && chats[reviewKey]) || emptyChat;

  const setChat = (reviewKey: string, update: (chat: ReviewChat) => ReviewChat) => {
    chats = { ...chats, [reviewKey]: update(getChat(reviewKey)) };
    for (const listener of listeners) {
      listener();
    }
  };

  /** Changes the turn the agent is writing. Events for a turn that has ended are dropped. */
  const updateStreamingTurn = (
    reviewKey: string,
    update: (parts: ReadonlyArray<ReviewChatPart>) => ReadonlyArray<ReviewChatPart>,
  ) => {
    setChat(reviewKey, (chat) => {
      const last = chat.messages.at(-1);
      return isStreaming(last)
        ? {
            ...chat,
            messages: [...chat.messages.slice(0, -1), { ...last, parts: update(last.parts) }],
          }
        : chat;
    });
  };

  /** Reads a review's saved conversation once, and puts it before anything written since. */
  const load = (reviewKey: string) => {
    let loading = saved.get(reviewKey);
    if (!loading) {
      loading = window.codiff.readReviewChat(reviewKey).then((stored) => {
        if (stored) {
          setChat(reviewKey, (chat) => ({
            agentId: stored.agentId,
            introducedSessionId: stored.sessionId,
            messages: [...stored.messages, ...chat.messages],
            sessionId: stored.sessionId,
          }));
        }
      });
      saved.set(reviewKey, loading);
    }
    return loading;
  };

  const isReplying = (reviewKey: string | null) => isStreaming(getChat(reviewKey).messages.at(-1));

  /** Runs one turn: sends the message, and records how the agent's turn ended. */
  const runTurn = async (context: ReviewChatContext, text: string, anchor?: ReviewChatAnchor) => {
    const reviewKey = getReviewChatKey(context.state);
    await load(reviewKey);
    const chat = getChat(reviewKey);
    // A conversation started with another agent can't be continued by this one.
    const sessionId = chat.agentId === context.agentId ? chat.sessionId : undefined;
    const focus = describeReviewerFocus(
      context.state,
      context.walkthrough,
      context.walkthroughStopId,
      anchor,
    );
    const background = [
      ...(sessionId && sessionId === chat.introducedSessionId
        ? []
        : [describeReview(context.state)]),
      ...(focus ? [focus] : []),
    ];

    const finish = (
      end: Partial<AgentMessage>,
      session?: { agentId: CodiffAgentBackend; sessionId: string },
    ) => {
      setChat(reviewKey, (current) => {
        const last = current.messages.at(-1);
        return {
          ...current,
          ...(session
            ? {
                agentId: session.agentId,
                // The agent answers with a different session when it could not continue the saved one.
                introducedSessionId:
                  sessionId && session.sessionId !== sessionId
                    ? current.introducedSessionId
                    : session.sessionId,
                sessionId: session.sessionId,
              }
            : {}),
          messages: isStreaming(last)
            ? [...current.messages.slice(0, -1), { ...last, ...end }]
            : current.messages,
        };
      });
      const ended = getChat(reviewKey);
      if (ended.agentId && ended.sessionId) {
        void window.codiff.saveReviewChat(reviewKey, {
          agentId: ended.agentId,
          messages: ended.messages,
          sessionId: ended.sessionId,
        });
      }
    };

    try {
      const result = await window.codiff.promptReviewChat({
        prompt: [
          ...(background.length > 0
            ? [{ text: background.join('\n\n'), type: 'text' as const }]
            : []),
          { text, type: 'text' },
        ],
        reviewKey,
        root: context.state.root,
        ...(sessionId ? { sessionId } : {}),
      });
      finish(
        {
          agentId: result.agentId,
          status: result.stopReason === 'cancelled' ? 'cancelled' : 'done',
        },
        result,
      );
    } catch (error) {
      finish({ error: getErrorMessage(error), status: 'error' });
    }
  };

  return {
    /** Answers a tool's permission question. Null refuses it without choosing an option. */
    answerPermission: (reviewKey: string, toolCallId: string, optionId: string | null) => {
      updateStreamingTurn(reviewKey, (parts) => clearToolPermission(parts, toolCallId));
      void window.codiff.answerReviewChatPermission({ optionId, reviewKey, toolCallId });
    },
    /** Stops the reply being written. */
    cancel: (reviewKey: string) => {
      void window.codiff.cancelReviewChat(reviewKey);
    },
    getMessages: (reviewKey: string | null) => getChat(reviewKey).messages,
    isReplying,
    load,
    receiveEvent: (event: ReviewChatEvent) => {
      updateStreamingTurn(event.reviewKey, (parts) => applyReviewChatEvent(parts, event));
    },
    /** `send` returns false when the message wasn't sent, so a caller can keep the reviewer's text. */
    send: (context: ReviewChatContext, message: string, anchor?: ReviewChatAnchor) => {
      const reviewKey = getReviewChatKey(context.state);
      const text = message.trim();
      if (!text || isReplying(reviewKey)) {
        return false;
      }

      setChat(reviewKey, (chat) => ({
        ...chat,
        messages: [
          ...chat.messages,
          { ...(anchor ? { anchor } : {}), id: crypto.randomUUID(), role: 'user', text },
          {
            agentId: context.agentId,
            id: crypto.randomUUID(),
            parts: [],
            role: 'assistant',
            status: 'streaming',
          },
        ],
      }));
      void runTurn(context, text, anchor);
      return true;
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
};

/** `useReviewChatStore` creates the window's chat store and feeds it the events the agent sends. */
export function useReviewChatStore() {
  const [store] = useState(createReviewChatStore);
  // Agent events arrive from the main process, outside React, so the store listens for them here.
  useEffect(() => window.codiff.onReviewChatEvent(store.receiveEvent), [store]);
  return store;
}

/** The review's messages. Subscribing also reads the saved conversation from disk, once. */
export const useReviewChatMessages = (store: ReviewChatStore, reviewKey: string) => {
  const subscribe = useCallback(
    (listener: () => void) => {
      void store.load(reviewKey);
      return store.subscribe(listener);
    },
    [reviewKey, store],
  );
  return useSyncExternalStore(subscribe, () => store.getMessages(reviewKey));
};

export const useIsReviewChatReplying = (store: ReviewChatStore, reviewKey: string | null) =>
  useSyncExternalStore(store.subscribe, () => store.isReplying(reviewKey));
