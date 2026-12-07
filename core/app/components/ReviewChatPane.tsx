import {
  AssistantRuntimeProvider,
  AuiIf,
  ComposerPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  useExternalStoreRuntime,
  type ToolCallMessagePartProps,
} from '@assistant-ui/react';
import { XIcon as X } from '@phosphor-icons/react/X';
import { useMemo, type MouseEvent } from 'react';
import {
  linkRepositoryFiles,
  readRepositoryFileLink,
  type RepositoryFileLink,
} from '../../lib/review-chat-links.ts';
import {
  toThreadMessage,
  type ReviewChatMessageDetails,
  type ReviewChatToolDetails,
} from '../../lib/review-chat-thread.ts';
import type { ReviewChatAnchor } from '../../types.ts';
import {
  useReviewChatMessages,
  type ReviewChatContext,
  type ReviewChatStore,
} from '../hooks/useReviewChat.ts';
import { ReadOnlyMarkdownView } from './ReadOnlyMarkdownView.tsx';

const getAnchorLabel = (anchor: ReviewChatAnchor) => {
  const fileName = anchor.filePath.split('/').at(-1) ?? anchor.filePath;
  if (anchor.lineNumber == null) {
    return fileName;
  }
  return anchor.startLineNumber != null && anchor.startLineNumber !== anchor.lineNumber
    ? `${fileName}:${anchor.startLineNumber}-${anchor.lineNumber}`
    : `${fileName}:${anchor.lineNumber}`;
};

/** The agent names files by their full path on disk. The review knows them relative to the repository. */
const toRepositoryPath = (path: string, repositoryRoot: string) =>
  path.startsWith(`${repositoryRoot}/`) ? path.slice(repositoryRoot.length + 1) : path;

/** What the agent calls a finished tool call, in the reviewer's words. */
const TOOL_STATUS_LABELS = {
  completed: 'Done',
  failed: 'Failed',
  in_progress: 'Running',
  pending: 'Waiting',
} as const;

function ReviewChatToolCall({
  onOpenFile,
  repositoryRoot,
  tool,
}: {
  onOpenFile: (link: RepositoryFileLink) => void;
  repositoryRoot: string;
  tool: ToolCallMessagePartProps;
}) {
  // The details were put in the arguments by `toThreadMessage`.
  const { locations, status, title }: ReviewChatToolDetails = tool.args;
  const { approval } = tool;
  return (
    <div className={`review-chat-tool is-${status}`}>
      <div className="review-chat-tool-title">
        <span>{title.replaceAll(`${repositoryRoot}/`, '')}</span>
        <span className="review-chat-tool-status">{TOOL_STATUS_LABELS[status]}</span>
      </div>
      {locations.length > 0 ? (
        <div className="review-chat-tool-locations">
          {locations.map(({ line, path }) => {
            const repositoryPath = toRepositoryPath(path, repositoryRoot);
            return (
              <button
                className="review-chat-anchor"
                key={`${path}:${line ?? ''}`}
                onClick={() =>
                  onOpenFile({
                    ...(line == null ? {} : { lineNumber: line }),
                    path: repositoryPath,
                  })
                }
                title={repositoryPath}
                type="button"
              >
                {repositoryPath.split('/').at(-1)}
                {line == null ? '' : `:${line}`}
              </button>
            );
          })}
        </div>
      ) : null}
      {approval?.options ? (
        <div className="review-chat-permission">
          {approval.options.map((option) => (
            <button
              className="review-comment-action"
              key={option.id}
              onClick={() => void tool.respondToApproval({ optionId: option.id })}
              type="button"
            >
              {option.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The review's conversation with the agent, shown beside the diff.
 *
 * One pane holds every question asked in a review, whether it was typed here
 * or asked from a note on a line, so the agent's answers build on each other.
 *
 * The thread, its messages and the message box are a chat component library's
 * unstyled parts. They bring the scrolling, the keyboard handling and the
 * send and stop states. The review's chat store stays the owner of the
 * messages, and the library reads them through `toThreadMessage`.
 */
export function ReviewChatPane({
  agentLabel,
  context,
  isReplying,
  onClose,
  onOpenFile,
  reviewKey,
  store,
  width,
}: {
  agentLabel: string;
  context: ReviewChatContext;
  isReplying: boolean;
  onClose: () => void;
  /** Shows a file the conversation points at: a question's code, or a link in a reply. */
  onOpenFile: (link: RepositoryFileLink) => void;
  reviewKey: string;
  store: ReviewChatStore;
  width: number;
}) {
  const messages = useReviewChatMessages(store, reviewKey);
  const changedPaths = useMemo(
    () => new Set(context.state.files.map((file) => file.path)),
    [context.state.files],
  );
  const repositoryRoot = context.state.root;

  const runtime = useExternalStoreRuntime({
    convertMessage: toThreadMessage,
    isRunning: isReplying,
    messages,
    onCancel: async () => store.cancel(reviewKey),
    onNew: async (message) => {
      const [part] = message.content;
      if (part?.type === 'text') {
        store.send(context, part.text);
      }
    },
    onRespondToToolApproval: ({ approvalId, optionId }) =>
      store.answerPermission(reviewKey, approvalId, optionId ?? null),
  });

  // A reply's links are drawn by the Markdown view, which knows nothing about
  // the repository, so the pane handles a click on any of them here.
  const openLink = (event: MouseEvent<HTMLDivElement>) => {
    const target = (event.target as Element).closest('a')?.getAttribute('href');
    if (!target) {
      return;
    }

    event.preventDefault();
    const fileLink = readRepositoryFileLink(target);
    if (fileLink) {
      onOpenFile(fileLink);
    } else {
      // The app sends a new window for a web address to the system's browser.
      window.open(target, '_blank', 'noreferrer');
    }
  };

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <aside aria-label={`Chat with ${agentLabel}`} className="review-chat-pane" style={{ width }}>
        <header className="review-chat-header">
          <strong>Ask {agentLabel}</strong>
          <button
            aria-label="Close chat"
            className="review-top-bar-icon-button"
            onClick={onClose}
            title="Close chat"
            type="button"
          >
            <X aria-hidden size={14} weight="bold" />
          </button>
        </header>
        <ThreadPrimitive.Viewport className="review-chat-scroller">
          <AuiIf condition={(state) => state.thread.isEmpty}>
            <p className="review-chat-empty">
              Ask about this change, or ask for a fix. {agentLabel} can read the repository, run
              commands and edit files.
            </p>
          </AuiIf>
          <div className="review-chat-turns" onClick={openLink}>
            <ThreadPrimitive.Messages>
              {({ message }) => {
                if (message.role === 'user') {
                  const { anchor } = message.metadata.custom as ReviewChatMessageDetails;
                  return (
                    <MessagePrimitive.Root className="review-chat-question">
                      {anchor ? (
                        <button
                          className="review-chat-anchor"
                          onClick={() =>
                            onOpenFile({
                              ...(anchor.lineNumber == null
                                ? {}
                                : { lineNumber: anchor.lineNumber }),
                              path: anchor.filePath,
                            })
                          }
                          title={anchor.filePath}
                          type="button"
                        >
                          {getAnchorLabel(anchor)}
                        </button>
                      ) : null}
                      <MessagePrimitive.Parts>
                        {({ part }) => (part.type === 'text' ? <p>{part.text}</p> : null)}
                      </MessagePrimitive.Parts>
                    </MessagePrimitive.Root>
                  );
                }

                const { status } = message;
                return (
                  <MessagePrimitive.Root className="review-chat-turn">
                    <MessagePrimitive.Parts>
                      {({ part }) =>
                        part.type === 'tool-call' ? (
                          <ReviewChatToolCall
                            onOpenFile={onOpenFile}
                            repositoryRoot={repositoryRoot}
                            tool={part}
                          />
                        ) : part.type === 'reasoning' ? (
                          <details className="review-chat-thought">
                            <summary>Thinking</summary>
                            <p>{part.text}</p>
                          </details>
                        ) : part.type === 'text' ? (
                          <ReadOnlyMarkdownView
                            ariaLabel={`${agentLabel} reply`}
                            className="review-comment-markdown-editor review-chat-reply"
                            contentClassName="review-comment-input read-only"
                            value={linkRepositoryFiles(part.text, repositoryRoot, changedPaths)}
                            variant="embedded"
                          />
                        ) : null
                      }
                    </MessagePrimitive.Parts>
                    {status?.type === 'running' && message.content.length === 0 ? (
                      <div className="review-chat-reply is-waiting">Waiting for {agentLabel}…</div>
                    ) : null}
                    {status?.type === 'incomplete' && status.reason === 'cancelled' ? (
                      <div className="review-chat-reply is-waiting">Stopped.</div>
                    ) : null}
                    {status?.type === 'incomplete' && status.reason === 'error' ? (
                      <div className="review-chat-reply error" role="alert">
                        {String(status.error)}
                      </div>
                    ) : null}
                  </MessagePrimitive.Root>
                );
              }}
            </ThreadPrimitive.Messages>
          </div>
        </ThreadPrimitive.Viewport>
        <ComposerPrimitive.Root className="review-chat-composer">
          <ComposerPrimitive.Input
            aria-label={`Ask ${agentLabel}`}
            placeholder="Ask about this change"
            rows={1}
          />
          <div className="review-chat-composer-actions">
            <AuiIf condition={(state) => state.thread.isRunning}>
              <ComposerPrimitive.Cancel className="review-comment-action">
                Stop
              </ComposerPrimitive.Cancel>
            </AuiIf>
            <AuiIf condition={(state) => !state.thread.isRunning}>
              <ComposerPrimitive.Send className="review-comment-action">
                Send
              </ComposerPrimitive.Send>
            </AuiIf>
          </div>
        </ComposerPrimitive.Root>
      </aside>
    </AssistantRuntimeProvider>
  );
}
