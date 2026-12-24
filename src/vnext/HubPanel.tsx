import { useEffect, useRef, useState } from 'react';
import { HubClient, type HubSenderToken } from '@flowstate/adapters';
import {
  AUTH_ERROR_MESSAGES,
  createAuthClient,
  isAuthErrorCode,
  type User,
} from '@bbthorson/atproto-cf-auth/client';
import { Copy, Radio, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

const auth = createAuthClient({ basePath: '/hub/auth' });
const hub = new HubClient();

/** `#hub` or `#hub-error=<code>`: how the Hub's sign-in reports back. Read once, then cleared. */
const signInResult = window.location.hash.match(/^#hub(?:-error=(\w+))?$/);
if (signInResult) window.history.replaceState({}, '', window.location.pathname + window.location.search);

export const returnedFromHubSignIn = signInResult !== null;

function initialMessage(): string | null {
  const code = signInResult?.[1];
  if (!code) return null;
  return AUTH_ERROR_MESSAGES[isAuthErrorCode(code) ? code : 'callback_failed'];
}

/** Sign-in and sender links for the optional Hub. */
export function HubPanel({ contextId }: { contextId: string }) {
  const ref = useRef<HTMLElement>(null);
  const [status, setStatus] = useState<'loading' | 'unavailable' | 'ready'>('loading');
  const [user, setUser] = useState<User | null>(null);
  const [tokens, setTokens] = useState<HubSenderToken[]>([]);
  const [handle, setHandle] = useState('');
  const [label, setLabel] = useState('');
  const [message, setMessage] = useState(initialMessage);

  const run = async (work: () => Promise<void>) => {
    setMessage(null);
    try {
      await work();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Something went wrong.');
    }
  };

  useEffect(() => {
    void (async () => {
      try {
        if (!(await hub.isAvailable())) {
          setStatus('unavailable');
          return;
        }
        const signedIn = await auth.getUser();
        setUser(signedIn);
        if (signedIn) setTokens(await hub.listSenderTokens());
        setStatus('ready');
      } catch (err) {
        setMessage(err instanceof Error ? err.message : 'Could not reach the Hub.');
        setStatus('ready');
      } finally {
        if (returnedFromHubSignIn) ref.current?.scrollIntoView({ block: 'start' });
      }
    })();
  }, []);

  const copy = (token: HubSenderToken) => navigator.clipboard.writeText(hub.inboxUrl(token.token));

  return (
    <section ref={ref} className="space-y-2 border-t pt-4" aria-busy={status === 'loading'}>
      <div className="flex items-center gap-1.5">
        <Radio className="h-3.5 w-3.5 text-muted-foreground" />
        <h3 className="text-sm font-semibold">Cloudflare Hub (Optional)</h3>
      </div>

      {status === 'unavailable' && (
        <p className="text-xs text-muted-foreground">No Hub is set up here. Everything else works without one.</p>
      )}

      {status === 'ready' && !user && (
        <>
          <p className="text-xs text-muted-foreground">
            Sign in to give services like Home Assistant or CI a private link for sending events. The Hub only learns who
            you are; it can&apos;t read or change your account.
          </p>
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void run(() => auth.signIn(handle));
            }}
          >
            <Input
              value={handle}
              onChange={(e) => setHandle(e.target.value)}
              placeholder="you.bsky.social"
              aria-label="Hub sign-in handle"
              autoCapitalize="none"
              autoCorrect="off"
              className="text-xs"
            />
            <Button size="sm" type="submit" disabled={!handle.trim()}>
              Sign in
            </Button>
          </form>
        </>
      )}

      {user && (
        <>
          <div className="flex items-center justify-between gap-2">
            <p className="truncate text-xs text-muted-foreground">Signed in as {user.handle ?? user.did}</p>
            <Button
              size="sm"
              variant="ghost"
              onClick={() =>
                void run(async () => {
                  await auth.signOut();
                  setUser(null);
                  setTokens([]);
                })
              }
            >
              Sign out
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            Each link lets its holder send events into this Context, and nothing else. Revoke one without affecting the
            rest.
          </p>
          {tokens.length > 0 && (
            <div className="divide-y rounded-md border">
              {tokens.map((t) => (
                <div key={t.token} className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs">
                  <span className="truncate font-medium">{t.label}</span>
                  <div className="flex items-center gap-1">
                    <Button
                      size="icon"
                      variant="ghost"
                      className="h-6 w-6"
                      aria-label={`Copy link for ${t.label}`}
                      onClick={() =>
                        void run(async () => {
                          await copy(t);
                          setMessage(`Copied the link for "${t.label}".`);
                        })
                      }
                    >
                      <Copy className="h-3 w-3" />
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      className="h-6 w-6"
                      aria-label={`Revoke ${t.label}`}
                      onClick={() =>
                        void run(async () => {
                          await hub.revokeSenderToken(t.token);
                          setTokens((prev) => prev.filter((other) => other.token !== t.token));
                          setMessage(`Revoked "${t.label}".`);
                        })
                      }
                    >
                      <Trash2 className="h-3 w-3" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
          <form
            className="flex gap-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                const created = await hub.createSenderToken(label.trim(), [contextId]);
                setTokens((prev) => [...prev, created]);
                setLabel('');
                setMessage(`Created a link for "${created.label}". Copy it from the list.`);
              });
            }}
          >
            <Input
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="Sender name (e.g. Home Assistant)"
              aria-label="Sender name"
              className="h-8 text-xs"
            />
            <Button size="sm" type="submit" variant="outline" className="h-8" disabled={!label.trim()}>
              Create
            </Button>
          </form>
        </>
      )}

      {message && (
        <p role="status" className="text-xs text-muted-foreground">
          {message}
        </p>
      )}
    </section>
  );
}
