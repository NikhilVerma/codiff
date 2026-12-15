// @ts-check

/**
 * Images and videos in a private pull request's description sit behind links
 * that GitHub signs for five minutes.
 *
 * A window that keeps such a link can't load the file once the link expires. A
 * video stops part-way, because it asks for more of the file as it plays.
 *
 * So the window gets a link of the app's own that never expires. When the
 * window asks for it, the app looks up a signed link that is still valid and
 * passes the file through.
 */

const ATTACHMENT_SCHEME = 'codiff-attachment';

/**
 * A signed link is replaced this long before it expires, so a request that
 * starts with it still finishes. A design choice.
 */
const EXPIRY_MARGIN_SECONDS = 30;

/**
 * `getPullRequestAttachmentUrl` returns the app's own link for one attachment.
 *
 * The link keeps the file's extension, because the description shows a file as
 * a video or an image by its extension.
 *
 * @param {{id: string; pullRequestUrl: string; root: string; signedUrl: string}} attachment
 */
const getPullRequestAttachmentUrl = ({ id, pullRequestUrl, root, signedUrl }) => {
  const extension = /\.[a-z0-9]+$/i.exec(new URL(signedUrl).pathname)?.[0] ?? '';
  const url = new URL(`${ATTACHMENT_SCHEME}://pull-request/${id}${extension}`);
  url.searchParams.set('root', root);
  url.searchParams.set('url', pullRequestUrl);
  return url.href;
};

/**
 * GitHub puts the expiry time inside the link's `jwt` value. A link without a
 * readable time is used as it is.
 *
 * @param {string} signedUrl
 */
const isExpiring = (signedUrl) => {
  try {
    const payload = new URL(signedUrl).searchParams.get('jwt')?.split('.')[1] ?? '';
    const { exp } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return typeof exp === 'number' && exp - Date.now() / 1000 < EXPIRY_MARGIN_SECONDS;
  } catch {
    return false;
  }
};

/**
 * `createPullRequestAttachmentHandler` returns the function that answers a
 * request for one of the app's attachment links.
 *
 * It keeps each pull request's signed links, and reads them again from GitHub
 * when the one it needs is missing or about to expire.
 *
 * @param {{
 *   fetch: (url: string, init: {headers: Record<string, string>}) => Promise<Response>;
 *   readSignedUrls: (root: string, pullRequestUrl: string) => Promise<Record<string, string>>;
 * }} dependencies
 */
const createPullRequestAttachmentHandler = ({ fetch, readSignedUrls }) => {
  /** @type {Map<string, Promise<Record<string, string>>>} */
  const signedUrlsByPullRequest = new Map();

  /** @param {Request} request */
  return async (request) => {
    const { pathname, searchParams } = new URL(request.url);
    const id = pathname.slice(1).replace(/\.[a-z0-9]+$/i, '');
    const root = searchParams.get('root');
    const pullRequestUrl = searchParams.get('url');
    if (!id || !root || !pullRequestUrl) {
      return new Response(null, { status: 400 });
    }

    const key = `${root}\0${pullRequestUrl}`;
    let signedUrl = (await signedUrlsByPullRequest.get(key)?.catch(() => null))?.[id];
    if (!signedUrl || isExpiring(signedUrl)) {
      // A video asks for many parts at once. They share one read from GitHub.
      const reading = readSignedUrls(root, pullRequestUrl);
      signedUrlsByPullRequest.set(key, reading);
      signedUrl = (await reading)[id];
    }
    if (!signedUrl) {
      return new Response(null, { status: 404 });
    }

    // A video asks for one part of the file at a time, so the range is passed on.
    const range = request.headers.get('Range');
    return fetch(signedUrl, { headers: range ? { Range: range } : {} });
  };
};

module.exports = {
  ATTACHMENT_SCHEME,
  createPullRequestAttachmentHandler,
  getPullRequestAttachmentUrl,
};
