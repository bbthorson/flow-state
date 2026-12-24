import { formatScalar, parseFlow, type Flow } from '@flowstate/core';
import { createHubAuth, HUB_AUTH_PATH, hubIdFor, type HubAuth, type HubAuthEnv } from './hub-auth';
import {
  UserHubEngine,
  type PushSubscriptionRecord,
  type SenderTokenRecord,
} from './hub-engine';

interface DurableObjectStorageLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T = unknown>(key: string, value: T): Promise<void>;
}

interface DurableObjectStateLike {
  storage: DurableObjectStorageLike;
}

interface DurableObjectStubLike {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): DurableObjectStubLike;
}

export { HubAuthDO } from './hub-auth';

/** Carries the caller's Hub ID to their Durable Object. Always set by the Worker, never by the caller. */
const HUB_ID_HEADER = 'x-flowstate-hub-id';

export interface HubWorkerEnv extends HubAuthEnv {
  ASSETS: { fetch(request: Request): Promise<Response> };
  USER_HUB?: DurableObjectNamespaceLike;
}

interface PersistedHubState {
  tokens: SenderTokenRecord[];
  pushSubs: PushSubscriptionRecord[];
  hubFlows: Flow[];
}

/**
 * Per-user Cloudflare Durable Object (`USER_HUB` binding in `wrangler.hub.jsonc`).
 *
 * Trusts its caller: the Worker admits only the signed-in owner to everything
 * but `/ingress`, which checks the sender token itself.
 *
 * Isolates each user's sender tokens, Web Push subscriptions, and opt-in
 * `executionTarget: 'hub'` flows in their own SQLite-backed DO instance.
 */
export class UserHubDO {
  private state: DurableObjectStateLike;
  private engine: UserHubEngine | null = null;
  private persisted: PersistedHubState = { tokens: [], pushSubs: [], hubFlows: [] };

  constructor(state: DurableObjectStateLike) {
    this.state = state;
  }

  private async getEngine(): Promise<UserHubEngine> {
    if (this.engine) return this.engine;

    const saved = await this.state.storage.get<PersistedHubState>('hub_state');
    if (saved) {
      this.persisted = saved;
    }

    const engine = new UserHubEngine({
      sendWebPush: async (_sub, _event) => {
        // Encrypted RFC 8291 Web Push delivery is wired here once VAPID keys are configured.
      },
      dispatchCommand: async (_cmd) => ({ ok: true, message: 'Queued by Hub DO' }),
    });

    for (const t of this.persisted.tokens) engine.registerToken(t);
    for (const s of this.persisted.pushSubs) engine.registerPushSubscription(s);
    for (const f of this.persisted.hubFlows) engine.upsertHubFlow(f);

    this.engine = engine;
    return engine;
  }

  private async saveState(): Promise<void> {
    await this.state.storage.put('hub_state', this.persisted);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const engine = await this.getEngine();

    // POST /ingress/:token — external HTTPS sender event
    const ingressMatch = url.pathname.match(/^\/ingress\/([^/]+)$/);
    if (request.method === 'POST' && ingressMatch) {
      const token = decodeURIComponent(ingressMatch[1]!);
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
      }
      const res = await engine.handleHttpsIngress(token, body);
      return Response.json(res, { status: res.status });
    }

    // GET /tokens — list active (non-revoked) sender tokens
    if (request.method === 'GET' && url.pathname === '/tokens') {
      return Response.json({
        tokens: this.persisted.tokens.filter((t) => !t.revoked),
      });
    }

    // POST /tokens — mint a scoped per-sender HTTPS inbox token
    if (request.method === 'POST' && url.pathname === '/tokens') {
      const body = (await request.json()) as Partial<SenderTokenRecord>;
      const record: SenderTokenRecord = {
        token: `${request.headers.get(HUB_ID_HEADER)}.${crypto.randomUUID().replace(/-/g, '')}`,
        label: formatScalar(body.label) || 'External Sender',
        allowedContexts: Array.isArray(body.allowedContexts) ? body.allowedContexts : undefined,
        revoked: false,
        createdAt: new Date().toISOString(),
      };
      engine.registerToken(record);
      this.persisted.tokens = [...this.persisted.tokens, record];
      await this.saveState();
      return Response.json(record, { status: 201 });
    }

    // DELETE /tokens/:token — revoke one sender token without affecting any other sender
    const deleteTokenMatch = url.pathname.match(/^\/tokens\/([^/]+)$/);
    if (request.method === 'DELETE' && deleteTokenMatch) {
      const token = decodeURIComponent(deleteTokenMatch[1]!);
      const revoked = engine.revokeToken(token);
      if (!revoked) {
        return Response.json({ error: 'Token not found' }, { status: 404 });
      }
      this.persisted.tokens = this.persisted.tokens.map((t) =>
        t.token === token ? { ...t, revoked: true } : t,
      );
      await this.saveState();
      return Response.json({ ok: true, revoked: token });
    }

    // POST /push/subscribe — register a device Web Push subscription
    if (request.method === 'POST' && url.pathname === '/push/subscribe') {
      const sub = (await request.json()) as PushSubscriptionRecord;
      engine.registerPushSubscription(sub);
      this.persisted.pushSubs = [
        ...this.persisted.pushSubs.filter((s) => s.id !== sub.id),
        sub,
      ];
      await this.saveState();
      return Response.json({ ok: true }, { status: 201 });
    }

    // POST /flows — sync an opt-in `executionTarget: 'hub'` flow
    if (request.method === 'POST' && url.pathname === '/flows') {
      const parsed = parseFlow(await request.json().catch(() => null));
      if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });
      const flow = parsed.data;
      engine.upsertHubFlow(flow);
      this.persisted.hubFlows = [
        ...this.persisted.hubFlows.filter((f) => f.id !== flow.id),
        ...(flow.executionTarget === 'hub' ? [flow] : []),
      ];
      await this.saveState();
      return Response.json({ ok: true });
    }

    return Response.json({ error: 'Not found' }, { status: 404 });
  }
}

const authByEnv = new WeakMap<HubWorkerEnv, HubAuth | null>();

function hubAuth(env: HubWorkerEnv): HubAuth | null {
  let auth = authByEnv.get(env);
  if (auth === undefined) {
    auth = createHubAuth(env);
    authByEnv.set(env, auth);
  }
  return auth;
}

const json = (error: string, status: number) => Response.json({ error }, { status });

/**
 * Cloudflare Worker entry: `/hub/*` plus the static PWA.
 *
 *   GET  /hub/health        liveness, and whether this deployment has a Hub
 *   *    /hub/auth/*        sign-in (see `hub-auth.ts`)
 *   *    /hub/me/*          the signed-in user's own Hub: tokens, push, flows
 *   POST /hub/e/:token      external senders, authorized by the token alone
 *
 * A sender token is `<hubId>.<secret>`, which routes to its Durable Object
 * without a lookup table. Holding one never grants access to `/hub/me`.
 */
export default {
  async fetch(request: Request, env: HubWorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/hub/')) return env.ASSETS.fetch(request);

    const auth = hubAuth(env);
    if (url.pathname === '/hub/health') {
      return Response.json({ ok: true, service: 'flow-state-hub', configured: Boolean(auth && env.USER_HUB) });
    }
    if (!auth || !env.USER_HUB) {
      return json('This Hub is not set up. See "Hub setup" in README.md.', 503);
    }

    // The app's own routes are for the app's own pages. SameSite=Lax already withholds the cookie
    // cross-site; this also covers sign-in, which has no cookie yet, and same-site subdomains.
    const origin = request.headers.get('origin');
    if (origin && origin !== url.origin && !url.pathname.startsWith('/hub/e/')) {
      return json('Cross-origin request refused', 403);
    }

    if (url.pathname.startsWith(`${HUB_AUTH_PATH}/`)) {
      return (await auth.handle(request)) ?? json('Not found', 404);
    }

    const { USER_HUB } = env;
    const forward = (hubId: string, path: string) => {
      const inner = new Request(`https://hub.internal${path}`, request);
      inner.headers.delete('cookie');
      inner.headers.set(HUB_ID_HEADER, hubId);
      return USER_HUB.get(USER_HUB.idFromName(hubId)).fetch(inner);
    };

    if (request.method === 'POST' && url.pathname.startsWith('/hub/e/')) {
      const token = url.pathname.slice('/hub/e/'.length);
      const hubId = token.match(/^([a-f0-9]{32})\.[a-f0-9]{32}$/)?.[1];
      if (!hubId) return json('Malformed sender token', 401);
      return forward(hubId, `/ingress/${token}`);
    }

    if (url.pathname.startsWith('/hub/me/')) {
      const user = await auth.getUser(request);
      if (!user) return json('Sign in to use your Hub', 401);
      return forward(await hubIdFor(user.did), url.pathname.slice('/hub/me'.length));
    }

    return json('Not found', 404);
  },
};
