import { expect, test, vi } from 'vite-plus/test';
import {
  createPullRequestAttachmentHandler,
  getPullRequestAttachmentUrl,
} from '../pull-request-attachments.cjs';

const id = '013867d7-8788-4446-9c66-75d6ba74a91a';
const pullRequestUrl = 'https://github.com/owner/repo/pull/1';

const sign = (secondsLeft: number) => {
  const payload = Buffer.from(
    JSON.stringify({ exp: Math.round(Date.now() / 1000) + secondsLeft }),
  ).toString('base64url');
  return `https://private-user-images.githubusercontent.com/1/2-${id}.mp4?jwt=header.${payload}.signature`;
};

test('an attachment is loaded through a signed link that is still valid', async () => {
  const expiring = sign(5);
  const fresh = sign(300);
  const readSignedUrls = vi
    .fn<() => Promise<Record<string, string>>>()
    .mockResolvedValueOnce({ [id]: expiring })
    .mockResolvedValue({ [id]: fresh });
  const fetch = vi.fn(async () => new Response('part', { status: 206 }));
  const handle = createPullRequestAttachmentHandler({ fetch, readSignedUrls });
  const request = () =>
    new Request(
      getPullRequestAttachmentUrl({ id, pullRequestUrl, root: '/repo', signedUrl: expiring }),
      { headers: { Range: 'bytes=0-9' } },
    );

  // The first read returns a link that is about to expire. It is still used for that request.
  await handle(request());
  // The next request reads from GitHub again, and later ones reuse that link.
  await handle(request());
  await handle(request());

  expect(readSignedUrls).toHaveBeenCalledTimes(2);
  expect(readSignedUrls).toHaveBeenCalledWith('/repo', pullRequestUrl);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([expiring, fresh, fresh]);
  // A video loads the file in parts, so the requested part is passed on.
  expect(fetch).toHaveBeenLastCalledWith(fresh, { headers: { Range: 'bytes=0-9' } });
});

test('an attachment the pull request does not have is not found', async () => {
  const handle = createPullRequestAttachmentHandler({
    fetch: vi.fn(),
    readSignedUrls: async () => ({}),
  });
  const response = await handle(
    new Request(
      getPullRequestAttachmentUrl({ id, pullRequestUrl, root: '/repo', signedUrl: sign(300) }),
    ),
  );
  expect(response.status).toBe(404);
});
