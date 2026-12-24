import type { Flow } from '@flowstate/core';

export interface HubSenderToken {
  token: string;
  label: string;
  allowedContexts?: string[];
  revoked: boolean;
  createdAt: string;
}

/**
 * Browser client for the optional self-hostable Flow State Cloudflare Hub.
 * Every call but `health` acts on the signed-in user's own Hub, found from the
 * session cookie; sign-in itself is `@bbthorson/atproto-cf-auth/client`.
 */
export class HubClient {
  private baseUrl: string;
  private fetchImpl: typeof fetch;

  constructor(options: { baseUrl?: string; fetchImpl?: typeof fetch } = {}) {
    this.baseUrl = (options.baseUrl ?? '').replace(/\/$/, '');
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  /** Build the external HTTPS inbox URL for a sender token. */
  inboxUrl(token: string, origin = typeof location !== 'undefined' ? location.origin : 'https://flowstate.app'): string {
    const base = this.baseUrl || origin;
    return `${base}/hub/e/${encodeURIComponent(token)}`;
  }

  /** Whether this deployment has a Hub that is set up. */
  async isAvailable(): Promise<boolean> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/hub/health`);
      const body = (await res.json()) as { configured?: boolean };
      return res.ok && body.configured === true;
    } catch {
      return false;
    }
  }

  async listSenderTokens(): Promise<HubSenderToken[]> {
    const res = await this.fetchImpl(`${this.baseUrl}/hub/me/tokens`);
    if (!res.ok) throw new Error(`Hub returned ${res.status}`);
    const data = (await res.json()) as { tokens?: HubSenderToken[] };
    return data.tokens ?? [];
  }

  async createSenderToken(label: string, allowedContexts?: string[]): Promise<HubSenderToken> {
    const res = await this.fetchImpl(`${this.baseUrl}/hub/me/tokens`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label, allowedContexts }),
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(err.error ?? `Hub returned ${res.status}`);
    }
    return (await res.json()) as HubSenderToken;
  }

  async revokeSenderToken(token: string): Promise<void> {
    const res = await this.fetchImpl(
      `${this.baseUrl}/hub/me/tokens/${encodeURIComponent(token)}`,
      { method: 'DELETE' },
    );
    if (!res.ok) throw new Error(`Failed to revoke token (${res.status})`);
  }

  async syncHubFlow(flow: Flow): Promise<void> {
    const res = await this.fetchImpl(`${this.baseUrl}/hub/me/flows`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(flow),
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(err.error ?? `Hub returned ${res.status}`);
    }
  }
}
