import { AUTH_ERROR_MESSAGES, createAtprotoAuth, type AuthStore } from '@bbthorson/atproto-cf-auth/server';

/**
 * Sign-in for the Hub.
 *
 * Uses atproto-cf-auth in identity mode: it proves which DID signed in and then
 * revokes the OAuth tokens, so the Hub never holds anything that can act on the
 * account. What remains is a session of our own that says who is signed in.
 */

interface AuthStorageLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T = unknown>(key: string, value: T): Promise<void>;
  deleteAll(): Promise<void>;
  setAlarm(time: number): Promise<void>;
}

export interface AuthNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> };
}

export interface HubAuthEnv {
  HUB_AUTH?: AuthNamespaceLike;
  /** 32+ random characters. Seals sign-in state at rest. */
  HUB_SESSION_SECRET?: string;
}

interface Entry {
  value: string;
  expiresAt: number;
}

/**
 * One expiring value per instance (`HUB_AUTH` binding). A Durable Object rather
 * than KV because a sign-in reads its state back seconds after writing it, and
 * signing out must take effect everywhere at once.
 */
export class HubAuthDO {
  constructor(private readonly state: { storage: AuthStorageLike }) {}

  async fetch(request: Request): Promise<Response> {
    const { storage } = this.state;
    if (request.method === 'PUT') {
      const entry = (await request.json()) as Entry;
      await storage.put('entry', entry);
      await storage.setAlarm(entry.expiresAt);
      return new Response(null, { status: 204 });
    }
    if (request.method === 'DELETE') {
      await storage.deleteAll();
      return new Response(null, { status: 204 });
    }
    const entry = await storage.get<Entry>('entry');
    if (!entry || entry.expiresAt <= Date.now()) return new Response(null, { status: 404 });
    return new Response(entry.value);
  }

  async alarm(): Promise<void> {
    await this.state.storage.deleteAll();
  }
}

function durableObjectStore(namespace: AuthNamespaceLike): AuthStore {
  const at = (key: string) => namespace.get(namespace.idFromName(key));
  const url = 'https://hub-auth.internal/';
  const check = (res: Response) => {
    if (!res.ok) throw new Error(`Hub auth storage answered ${res.status}`);
  };
  return {
    async get(key) {
      const res = await at(key).fetch(url);
      if (res.status === 404) return undefined;
      check(res);
      return res.text();
    },
    async set(key, value, ttlSeconds) {
      const entry: Entry = { value, expiresAt: Date.now() + ttlSeconds * 1000 };
      check(await at(key).fetch(url, { method: 'PUT', body: JSON.stringify(entry) }));
    },
    async delete(key) {
      check(await at(key).fetch(url, { method: 'DELETE' }));
    },
  };
}

export const HUB_AUTH_PATH = '/hub/auth';
const COOKIE = 'flowstate_hub';
const SESSION_SECONDS = 30 * 24 * 60 * 60;

export interface HubUser {
  did: string;
  handle?: string;
  signedInAt: string;
}

export interface HubAuth {
  /** Answers `/hub/auth/*`, or null for any other path. */
  handle(request: Request): Promise<Response | null>;
  getUser(request: Request): Promise<HubUser | null>;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The public address of someone's Hub, and the first half of their sender
 * links. Hashed so a link doesn't show its holder whose account it belongs to.
 * It grants nothing: managing a Hub takes a session.
 */
export async function hubIdFor(did: string): Promise<string> {
  return (await sha256Hex(`flowstate-hub:${did}`)).slice(0, 32);
}

function sessionCookie(request: Request, value: string, maxAge: number): string {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${COOKIE}=${value}; Path=/hub; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure}`;
}

function readSessionId(request: Request): string | undefined {
  return request.headers.get('cookie')?.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([a-f0-9-]{36})(?:;|$)`))?.[1];
}

function redirect(location: string, cookie?: string): Response {
  const headers = new Headers({ location, 'cache-control': 'no-store' });
  if (cookie) headers.append('set-cookie', cookie);
  return new Response(null, { status: 303, headers });
}

/** Null when the deployment hasn't been given storage and a secret. */
export function createHubAuth(env: HubAuthEnv): HubAuth | null {
  if (!env.HUB_AUTH || !env.HUB_SESSION_SECRET) return null;
  const store = durableObjectStore(env.HUB_AUTH);
  // Keyed by a hash, so reading the storage does not yield usable cookies.
  const sessionKey = async (id: string) => `hub-session:${await sha256Hex(id)}`;

  const auth = createAtprotoAuth({
    appName: 'Flow State Hub',
    basePath: HUB_AUTH_PATH,
    store,
    secret: env.HUB_SESSION_SECRET,
    mode: 'identity',
    async onSignIn({ user, request }) {
      const id = crypto.randomUUID();
      await store.set(await sessionKey(id), JSON.stringify(user), SESSION_SECONDS);
      return redirect('/#hub', sessionCookie(request, id, SESSION_SECONDS));
    },
    // In the fragment, because the app reads every query parameter as a deep-link event.
    onSignInError: ({ code }) => redirect(`/#hub-error=${code}`),
  });

  async function getUser(request: Request): Promise<HubUser | null> {
    const id = readSessionId(request);
    const saved = id && (await store.get(await sessionKey(id)));
    return saved ? (JSON.parse(saved) as HubUser) : null;
  }

  return {
    getUser,
    async handle(request) {
      const { pathname } = new URL(request.url);
      // Identity mode leaves these three routes to the app. They answer as the library's browser client expects.
      if (request.method === 'POST' && pathname === `${HUB_AUTH_PATH}/login`) {
        const body = (await request.json().catch(() => null)) as { handle?: unknown } | null;
        const result = await auth.authorize(request, { handle: typeof body?.handle === 'string' ? body.handle : '' });
        if (!result.ok) {
          return Response.json(
            { error: result.error, message: AUTH_ERROR_MESSAGES[result.error] },
            { status: result.status },
          );
        }
        const headers = new Headers({ 'cache-control': 'no-store' });
        for (const cookie of result.cookies) headers.append('set-cookie', cookie);
        return Response.json({ url: result.url }, { headers });
      }
      if (request.method === 'GET' && pathname === `${HUB_AUTH_PATH}/session`) {
        const user = await getUser(request);
        return Response.json(user ? { authenticated: true, user } : { authenticated: false }, {
          headers: { 'cache-control': 'no-store' },
        });
      }
      if (request.method === 'POST' && pathname === `${HUB_AUTH_PATH}/logout`) {
        const id = readSessionId(request);
        if (id) await store.delete(await sessionKey(id));
        return Response.json({ ok: true }, { headers: { 'set-cookie': sessionCookie(request, '', 0) } });
      }
      return auth.handle(request);
    },
  };
}
