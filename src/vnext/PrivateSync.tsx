import { useCallback, useEffect, useRef, useState } from 'react';
import type { Flow } from '@flowstate/core';
import { isSameSyncedFlow, PersonalSpace, PersonalSpaceError, type SyncedFlow } from '@flowstate/adapters';
import type { RuntimeHost } from '@flowstate/runtime';
import { Loader2, Lock, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { isOAuthCallback, restoreSession, signIn, signOut } from './atproto-session';

type Session = NonNullable<Awaited<ReturnType<typeof restoreSession>>>;

/** True when this page load is the return leg of a sign-in. */
export const returnedFromSignIn = isOAuthCallback();

function describe(err: unknown): string {
  if (err instanceof PersonalSpaceError && /^(MethodNotImplemented|XRPCNotSupported|HTTP501)$/.test(err.code)) {
    return "Your AT Protocol host doesn't support private Spaces yet.";
  }
  return err instanceof Error ? err.message : 'Something went wrong.';
}

/**
 * Private sync through the user's Personal Space. Every copy is the user's
 * explicit choice: nothing here overwrites either side on its own.
 */
export function PrivateSync({
  host,
  flows,
  contextIds,
}: {
  host: Pick<RuntimeHost, 'saveFlow'>;
  flows: Flow[];
  contextIds: string[];
}) {
  const [session, setSession] = useState<Session | null>(null);
  const [handle, setHandle] = useState('');
  const [saved, setSaved] = useState<SyncedFlow[] | null>(null);
  const [skipped, setSkipped] = useState(0);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const run = useCallback(async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(describe(err));
    } finally {
      setBusy(false);
    }
  }, []);

  const refresh = useCallback(async (from: Session) => {
    const result = await new PersonalSpace(from).list();
    setSaved(result.flows);
    setSkipped(result.skipped);
  }, []);

  useEffect(() => {
    void run(async () => {
      const restored = await restoreSession();
      setSession(restored);
      if (restored) await refresh(restored);
    });
  }, [run, refresh]);

  const save = (toSave: Flow[]) =>
    run(async () => {
      if (!session) return;
      const space = new PersonalSpace(session);
      for (const flow of toSave) await space.save(flow);
      await refresh(session);
    });

  const bringIn = (incoming: Flow, local: Flow | undefined) =>
    run(async () => {
      await host.saveFlow({
        ...incoming,
        // Contexts aren't synced, so the flow may name one this device lacks.
        contextId: local?.contextId ?? (contextIds.includes(incoming.contextId) ? incoming.contextId : 'personal'),
        // A changed or new flow waits for the user to switch it on.
        active: false,
      });
    });

  const remove = (flowId: string) =>
    run(async () => {
      if (!session) return;
      await new PersonalSpace(session).remove(flowId);
      await refresh(session);
    });

  if (!session) {
    return (
      <Section busy={busy} error={error}>
        <p className="text-xs text-muted-foreground">
          Keep your flows in a private Space on your own AT Protocol account and pick them up on another device. Your
          host can read them; secrets stay on this device.
        </p>
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => signIn(handle));
          }}
        >
          <Input
            value={handle}
            onChange={(e) => setHandle(e.target.value)}
            placeholder="you.bsky.social"
            aria-label="AT Protocol handle"
            autoCapitalize="none"
            autoCorrect="off"
            className="text-xs"
          />
          <Button size="sm" type="submit" disabled={busy || !handle.trim()}>
            Sign in
          </Button>
        </form>
      </Section>
    );
  }

  const savedById = new Map((saved ?? []).map((s) => [s.flow.id, s.flow]));
  const localIds = new Set(flows.map((f) => f.id));
  const rows = [
    ...flows.map((local) => ({ local, remote: savedById.get(local.id) })),
    ...(saved ?? []).filter((s) => !localIds.has(s.flow.id)).map((s) => ({ local: undefined, remote: s.flow })),
  ];
  const unsaved = flows.filter((f) => !savedById.has(f.id));

  return (
    <Section busy={busy} error={error}>
      <div className="flex items-center justify-between gap-2">
        <p className="truncate font-mono text-[10px] text-muted-foreground">{session.did}</p>
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              setSession(null);
              setSaved(null);
              await signOut(session);
            })
          }
        >
          Sign out
        </Button>
      </div>

      {saved && rows.length === 0 && <p className="text-xs text-muted-foreground">No flows here or in your Space yet.</p>}
      {saved && rows.length > 0 && (
        <ul className="divide-y rounded-md border">
          {rows.map(({ local, remote }) => {
            const flow = (local ?? remote)!;
            const same = local && remote && isSameSyncedFlow(local, remote);
            return (
              <li key={flow.id} className="space-y-1.5 px-2.5 py-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="min-w-0 flex-1 truncate font-medium">{flow.name}</span>
                  <span className="shrink-0 text-muted-foreground">
                    {!remote ? 'Only here' : !local ? 'Only in Space' : same ? 'In sync' : 'Different'}
                  </span>
                  {remote && (
                    <Button
                      size="icon"
                      variant="ghost"
                      className="h-6 w-6 shrink-0"
                      disabled={busy}
                      aria-label={`Remove ${flow.name} from Space`}
                      onClick={() => void remove(flow.id)}
                    >
                      <Trash2 className="h-3.5 w-3.5 text-muted-foreground" />
                    </Button>
                  )}
                </div>
                {!same && (
                  <div className="flex gap-2">
                    {local && (
                      <Button size="sm" variant="outline" disabled={busy} onClick={() => void save([local])}>
                        {remote ? 'Save this version' : 'Save'}
                      </Button>
                    )}
                    {remote && (
                      <Button size="sm" variant="outline" disabled={busy} onClick={() => void bringIn(remote, local)}>
                        {local ? 'Use saved version' : 'Add to this device'}
                      </Button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {skipped > 0 && (
        <p className="text-xs text-muted-foreground">
          {skipped} saved {skipped === 1 ? "item isn't" : "items aren't"} readable by this version and{' '}
          {skipped === 1 ? 'was' : 'were'} left alone.
        </p>
      )}
      <div className="flex gap-2">
        {saved && unsaved.length > 1 && (
          <Button size="sm" className="flex-1" disabled={busy} onClick={() => void save(unsaved)}>
            Save all {unsaved.length}
          </Button>
        )}
        <Button size="sm" variant="outline" className="flex-1" disabled={busy} onClick={() => void run(() => refresh(session))}>
          Check for changes
        </Button>
      </div>
      <p className="text-[10px] text-muted-foreground">
        Flows you bring in arrive switched off. Contexts and the day plan aren&apos;t synced yet.
      </p>
    </Section>
  );
}

function Section({ busy, error, children }: { busy: boolean; error: string | null; children: React.ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    // Back from sign-in: the drawer opens at its top, far from this section.
    if (returnedFromSignIn && !busy) ref.current?.scrollIntoView({ block: 'start' });
  }, [busy]);

  return (
    <section ref={ref} className="space-y-2 border-t pt-4" aria-busy={busy}>
      <div className="flex items-center gap-1.5">
        <Lock className="h-3.5 w-3.5 text-muted-foreground" />
        <h3 className="text-sm font-semibold">Private Sync (Personal Space)</h3>
        {busy && <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />}
      </div>
      {children}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}
