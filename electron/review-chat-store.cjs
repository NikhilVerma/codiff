// @ts-check

/**
 * A review's chat should still be there after the app restarts.
 *
 * The agent remembers the conversation in its own session, but only the window
 * knows what it showed: which line a question pointed at, and how each tool
 * call ended. So the window's copy of the conversation is saved here, one file
 * per review, beside the id of the agent session it belongs to.
 */

const { createHash } = require('node:crypto');
const { mkdirSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { getConfigDir } = require('./config-dir.cjs');

const getReviewChatStoreDir = () => join(getConfigDir(), 'chats');

/** @param {string} reviewKey */
const getReviewChatStorePath = (reviewKey) =>
  join(getReviewChatStoreDir(), `${createHash('sha256').update(reviewKey).digest('hex')}.json`);

/** @param {string} reviewKey @returns {import('../core/types.ts').StoredReviewChat | null} */
const readStoredReviewChat = (reviewKey) => {
  try {
    const chat = JSON.parse(readFileSync(getReviewChatStorePath(reviewKey), 'utf8'));
    return chat && Array.isArray(chat.messages) ? chat : null;
  } catch {
    // No saved chat yet, or a file that can't be read: the review starts with an empty chat.
    return null;
  }
};

/** @param {string} reviewKey @param {import('../core/types.ts').StoredReviewChat} chat */
const writeStoredReviewChat = (reviewKey, chat) => {
  mkdirSync(getReviewChatStoreDir(), { recursive: true });
  const path = getReviewChatStorePath(reviewKey);
  // Write beside the file and rename, so a crash can't leave half a file.
  const temporaryPath = `${path}.${process.pid}.tmp`;
  writeFileSync(temporaryPath, JSON.stringify(chat));
  renameSync(temporaryPath, path);
};

module.exports = { readStoredReviewChat, writeStoredReviewChat };
