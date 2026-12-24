// @vitest-environment node
// (the default DOM environment hides cookie headers, as browsers do)
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import worker, { HubAuthDO, UserHubDO, type HubWorkerEnv } from './worker';
import { hubIdFor } from './hub-auth';

/** Stands in for the OAuth exchange only: `/callback?did=` is a verified sign-in as that DID. */
vi.mock('@bbthorson/atproto-cf-auth/server', () => ({
  AUTH_ERROR_MESSAGES: { invalid_handle: 'Enter a handle' },
  createAtprotoAuth: (options: {
    onSignIn: (event: { user: { did: string; signedInAt: string }; request: Request }) => Promise<Response>;
  }) => ({
    async authorize(_request: Request, { handle }: { handle: string }) {
      if (!handle) return { ok: false, error: 'invalid_handle', status: 400 };
      return { ok: true, url: `https://pds.test/?as=${handle}`, cookies: ['nonce=1'] };
    },
    async handle(request: Request) {
      const url = new URL(request.url);
      if (url.pathname !== '/hub/auth/callback') return null;
      const did = url.searchParams.get('did')!;
      return options.onSignIn({ user: { did, signedInAt: 'now' }, request });
    },
  }),
}));

const ORIGIN = 'https://flow.test';
const ALICE = 'did:plc:alice';
const BOB = 'did:plc:bob';

function namespace<T extends { fetch(request: Request): Promise<Response> }>(
  Class: new (state: { storage: never }) => T,
) {
  const instances = new Map<string, T>();
  return {
    names: instances,
    idFromName: (name: string) => name,
    get(id: unknown) {
      const name = String(id);
      let instance = instances.get(name);
      if (!instance) {
        const data = new Map<string, unknown>();
        const storage = {
          get: async (key: string) => data.get(key),
          put: async (key: string, value: unknown) => void data.set(key, value),
          deleteAll: async () => data.clear(),
          setAlarm: async () => {},
        };
        instance = new Class({ storage: storage as never });
        instances.set(name, instance);
      }
      const target = instance;
      return { fetch: (input: RequestInfo | URL, init?: RequestInit) => target.fetch(new Request(input, init)) };
    },
  };
}

let env: HubWorkerEnv;
beforeEach(() => {
  env = {
    ASSETS: { fetch: async () => new Response('SPA') },
    USER_HUB: namespace(UserHubDO as never),
    HUB_AUTH: namespace(HubAuthDO as never),
    HUB_SESSION_SECRET: 'x'.repeat(32),
  };
});

const call = (path: string, init: RequestInit = {}, cookie?: string) =>
  worker.fetch(
    new Request(ORIGIN + path, { ...init, headers: { ...(init.headers as object), ...(cookie ? { cookie } : {}) } }),
    env,
  );

async function signIn(did: string): Promise<string> {
  const res = await call(`/hub/auth/callback?did=${did}`);
  expect(res.headers.get('location')).toBe('/#hub');
  const cookie = res.headers.get('set-cookie')!;
  expect(cookie).toMatch(/HttpOnly; SameSite=Lax; Secure$/);
  return cookie.split(';')[0]!;
}

async function createLink(cookie: string, body: object = { label: 'Home Assistant' }): Promise<string> {
  const res = await call('/hub/me/tokens', { method: 'POST', body: JSON.stringify(body) }, cookie);
  expect(res.status).toBe(201);
  return ((await res.json()) as { token: string }).token;
}

const labels = async (cookie: string) => {
  const res = await call('/hub/me/tokens', {}, cookie);
  return ((await res.json()) as { tokens: Array<{ label: string }> }).tokens.map((t) => t.label);
};

const send = (token: string) =>
  call(`/hub/e/${token}`, { method: 'POST', body: JSON.stringify({ event: 'door.opened' }) });

describe('Hub access', () => {
  it('takes a link through its life: create, send, revoke', async () => {
    const alice = await signIn(ALICE);
    const token = await createLink(alice);
    expect(await labels(alice)).toEqual(['Home Assistant']);
    expect((await send(token)).status).toBe(202);

    expect((await call(`/hub/me/tokens/${token}`, { method: 'DELETE' }, alice)).status).toBe(200);
    expect((await send(token)).status).toBe(401);
  });

  it('gives someone holding a link no way to manage the Hub', async () => {
    const alice = await signIn(ALICE);
    const token = await createLink(alice);
    const hubId = token.split('.')[0]!;

    for (const path of ['tokens', 'flows', 'push/subscribe', `tokens/${token}`]) {
      for (const method of ['GET', 'POST', 'DELETE']) {
        const init = { method, ...(method === 'POST' ? { body: '{}' } : {}) };
        expect((await call(`/hub/me/${path}`, init)).status).toBe(401);
        expect((await call(`/hub/me/${path}`, init, `flowstate_hub=${token}`)).status).toBe(401);
        expect((await call(`/hub/u/${hubId}/${path}`, init)).status).toBe(404);
      }
    }
    expect(await labels(alice)).toEqual(['Home Assistant']);
  });

  it('keeps two people apart, whatever the request claims', async () => {
    const alice = await signIn(ALICE);
    const bob = await signIn(BOB);
    const token = await createLink(alice);

    const asAlice = { headers: { 'x-flowstate-hub-id': await hubIdFor(ALICE) } };
    const listed = await call('/hub/me/tokens', asAlice, bob);
    expect(await listed.json()).toEqual({ tokens: [] });
    expect((await call(`/hub/me/tokens/${token}`, { method: 'DELETE' }, bob)).status).toBe(404);
    expect((await send(token)).status).toBe(202);
  });

  it('chooses the token itself, and keeps the account out of it', async () => {
    const token = await createLink(await signIn(ALICE), { label: 'CI', token: 'chosen-by-caller' });
    expect(token).toMatch(/^[a-f0-9]{32}\.[a-f0-9]{32}$/);
    expect(token).not.toContain('alice');
  });

  it('ends the session on sign-out, even for a copied cookie', async () => {
    const alice = await signIn(ALICE);
    const session = async () => ((await (await call('/hub/auth/session', {}, alice)).json()) as { user?: object }).user;
    expect(await session()).toMatchObject({ did: ALICE });
    await call('/hub/auth/logout', { method: 'POST' }, alice);
    expect(await session()).toBeUndefined();
    expect((await call('/hub/me/tokens', {}, alice)).status).toBe(401);
  });

  it('ends the session when it expires', async () => {
    const alice = await signIn(ALICE);
    vi.useFakeTimers({ now: Date.now() + 31 * 24 * 60 * 60 * 1000 });
    try {
      expect((await call('/hub/me/tokens', {}, alice)).status).toBe(401);
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts a sign-in, bound to this browser', async () => {
    const start = (handle?: string) =>
      call('/hub/auth/login', { method: 'POST', body: JSON.stringify({ handle }) });
    const started = await start('alice.test');
    expect(await started.json()).toEqual({ url: 'https://pds.test/?as=alice.test' });
    expect(started.headers.get('set-cookie')).toBe('nonce=1');
    expect((await start()).status).toBe(400);
  });

  it('refuses other sites, except as senders', async () => {
    const alice = await signIn(ALICE);
    const token = await createLink(alice);
    const init = { method: 'POST', body: '{"event":"x"}', headers: { origin: 'https://evil.test' } };
    for (const path of ['/hub/me/tokens', '/hub/auth/login', '/hub/auth/logout']) {
      expect((await call(path, init, alice)).status).toBe(403);
    }
    expect((await call(`/hub/e/${token}`, init)).status).toBe(202);
  });

  it('refuses a flow that is not one', async () => {
    const res = await call('/hub/me/flows', { method: 'POST', body: '{"id":"f"}' }, await signIn(ALICE));
    expect(res.status).toBe(400);
  });
});

describe('Hub deployment', () => {
  it.each(['USER_HUB', 'HUB_AUTH', 'HUB_SESSION_SECRET'] as const)('stays closed without %s', async (missing) => {
    delete env[missing];
    expect(await (await call('/hub/health')).json()).toMatchObject({ configured: false });
    expect((await call('/hub/me/tokens')).status).toBe(503);
    expect((await call('/hub/auth/login', { method: 'POST' })).status).toBe(503);
  });

  it('serves the app everywhere else', async () => {
    expect(await (await call('/')).text()).toBe('SPA');
  });
});
