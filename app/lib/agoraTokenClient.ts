/**
 * agoraTokenClient.ts
 * Fetches a short-lived RTC token from our Next.js API route.
 * Runs only on the client — no sensitive secrets exposed.
 */

export interface TokenResponse {
  token: string;
  uid: number;
  channel: string;
}

/**
 * Request a token for `channel` from the local API route.
 * Throws on network error or a non-OK response.
 */
export async function fetchAgoraToken(channel: string): Promise<TokenResponse> {
  const res = await fetch(`/api/agora-token?channel=${encodeURIComponent(channel)}`);
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Token fetch failed (${res.status}): ${text}`);
  }
  return res.json() as Promise<TokenResponse>;
}
