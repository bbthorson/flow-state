import type { BrowserOAuthClient, OAuthSession } from '@atproto/oauth-client-browser';
import { PERSONAL_SPACE_SCOPE } from '@flowstate/adapters';

/**
 * Optional AT Protocol sign-in, used only for private sync.
 *
 * The OAuth client is large, so it is loaded on demand and stays out of the
 * launch path. Keep every import of it in this file dynamic or `import type`.
 */

const CALLBACK_PATH = '/oauth/callback';
/** Set while signed in, so a normal launch knows whether to load the client. */
const SIGNED_IN_KEY = 'flow-state-atproto-did';

let clientPromise: Promise<BrowserOAuthClient> | null = null;
let restorePromise: Promise<OAuthSession | null> | null = null;

/** Local development signs in as a loopback client, which has no hosted metadata. */
function loopbackMetadata() {
  const redirectUri = `http://127.0.0.1:${window.location.port}${CALLBACK_PATH}` as const;
  const params = new URLSearchParams({ redirect_uri: redirectUri, scope: PERSONAL_SPACE_SCOPE });
  return {
    client_id: `http://localhost?${params}`,
    redirect_uris: [redirectUri] as [typeof redirectUri],
    scope: PERSONAL_SPACE_SCOPE,
    response_types: ['code'] as ['code'],
    grant_types: ['authorization_code', 'refresh_token'] as ['authorization_code', 'refresh_token'],
    token_endpoint_auth_method: 'none' as const,
    application_type: 'native' as const,
    dpop_bound_access_tokens: true,
  };
}

function getClient(): Promise<BrowserOAuthClient> {
  clientPromise ??= import('@atproto/oauth-client-browser').then(async ({ BrowserOAuthClient }) => {
    if (window.location.protocol === 'https:') {
      return BrowserOAuthClient.load({
        clientId: `${window.location.origin}/oauth/client-metadata.json`,
        handleResolver: 'https://bsky.social',
      });
    }
    return new BrowserOAuthClient({
      clientMetadata: loopbackMetadata(),
      handleResolver: import.meta.env.VITE_DEV_PDS_URL ?? 'https://bsky.social',
      ...(import.meta.env.VITE_DEV_PLC_URL
        ? { plcDirectoryUrl: import.meta.env.VITE_DEV_PLC_URL, allowHttp: true }
        : {}),
    });
  });
  // A failed download (offline) must not stick for the life of the page.
  clientPromise.catch(() => (clientPromise = null));
  return clientPromise;
}

export function isOAuthCallback(): boolean {
  return typeof window !== 'undefined' && window.location.pathname === CALLBACK_PATH;
}

/**
 * Finish a sign-in redirect or restore an earlier session. Runs once per page:
 * a callback's code can only be redeemed once, and React may mount twice.
 */
export function restoreSession(): Promise<OAuthSession | null> {
  if (restorePromise) return restorePromise;
  const isCallback = isOAuthCallback();
  if (!isCallback && !localStorage.getItem(SIGNED_IN_KEY)) return Promise.resolve(null);

  restorePromise = (async () => {
    try {
      const result = await (await getClient()).init();
      if (!result) localStorage.removeItem(SIGNED_IN_KEY);
      else localStorage.setItem(SIGNED_IN_KEY, result.session.did);
      return result?.session ?? null;
    } finally {
      if (isCallback) window.history.replaceState({}, '', '/');
    }
  })();
  restorePromise.catch(() => (restorePromise = null));
  return restorePromise;
}

/** Leaves the page for the user's own server, which returns to the callback. */
export async function signIn(handle: string): Promise<void> {
  await (await getClient()).signInRedirect(handle.trim().replace(/^@/, ''));
}

export async function signOut(session: OAuthSession): Promise<void> {
  localStorage.removeItem(SIGNED_IN_KEY);
  restorePromise = null;
  await session.signOut();
}
