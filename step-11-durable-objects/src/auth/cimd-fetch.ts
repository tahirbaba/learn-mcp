/**
 * Fetches a client's Client ID Metadata Document (for example ChatGPT's
 * https://chatgpt.com/oauth/client.json) for the CIMD plugin.
 *
 * Rules, because the URL comes from whoever is connecting:
 * - HTTPS only.
 * - Never follow a redirect (301, 302, 303, 307, 308): a redirect could point the
 *   server at somewhere the client ID never named. They are refused.
 * - 304 Not Modified is allowed through: the plugin revalidates a cached document
 *   with If-None-Match, and 304 means "your copy is still good".
 * - A short timeout, so a slow host can't hold a sign-in open.
 *
 * Better Auth's Node fetcher also pins DNS to public addresses. Workers can't do
 * that from code, but a Worker's outbound fetch can't reach private networks
 * anyway, which covers the same risk (see NOTES.md).
 */
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const TIMEOUT_MS = 5000;

export async function fetchClientMetadata(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.protocol !== "https:") {
    throw new Error(`Client metadata must be served over HTTPS: ${url.href}`);
  }

  const response = await fetch(url, {
    ...init,
    redirect: "manual",
    signal: init?.signal ?? AbortSignal.timeout(TIMEOUT_MS),
  });

  if (REDIRECTS.has(response.status)) {
    throw new Error(`Refused a redirect (HTTP ${response.status}) while fetching client metadata from ${url.href}`);
  }
  return response;
}
