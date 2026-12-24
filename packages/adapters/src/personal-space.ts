import { parseFlow, type Flow, type FlowStep } from '@flowstate/core';

/**
 * Private sync of a user's own flows through their AT Protocol Personal Space.
 *
 * An account may read and write its own repo in a Space with an ordinary OAuth
 * session, so this needs no server, no Space credential, and no Spaces SDK.
 * Those only matter for reading other people's repos (Context Spaces).
 */

export const PERSONAL_SPACE_TYPE = 'app.flowstate.space.personal';
export const SYNCED_FLOW_COLLECTION = 'app.flowstate.syncedFlow';

/**
 * Everything the app asks for: the user's own Personal Space and one record
 * type in it. `transition:generic` would grant no Space access, and would hand
 * over the public repo for nothing. Must match `public/oauth/client-metadata.json`.
 */
export const PERSONAL_SPACE_SCOPE =
  `atproto space:${PERSONAL_SPACE_TYPE}?collection=${SYNCED_FLOW_COLLECTION}` +
  '&action=read_self&action=create&action=update&action=delete&manage=create';

/** The part of an OAuth session this needs (`OAuthSession` satisfies it). */
export interface PersonalSpaceSession {
  readonly did: string;
  fetchHandler(pathname: string, init?: RequestInit): Promise<Response>;
}

export interface SyncedFlow {
  flow: Flow;
  savedAt: string;
}

export class PersonalSpaceError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'PersonalSpaceError';
  }
}

function stripSecretValues(steps: FlowStep[]): FlowStep[] {
  return steps.map((step): FlowStep => {
    if (step.kind === 'variable' && step.secret) return { ...step, value: undefined };
    if (step.kind === 'condition') {
      const next = { ...step };
      if (step.then) next.then = stripSecretValues(step.then);
      if (step.else) next.else = stripSecretValues(step.else);
      return next;
    }
    return step;
  });
}

/**
 * A flow as it is stored. Secret values never leave the device, and neither
 * does `active`: whether a flow runs is each device's own choice, otherwise
 * switching on a second device would make everything fire twice.
 */
export function toSyncedDefinition(flow: Flow): Omit<Flow, 'active'> {
  const { active: _active, ...rest } = flow;
  return { ...rest, steps: stripSecretValues(flow.steps) };
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, v]) => [k, sortKeys(v)]),
    );
  }
  return value;
}

/**
 * Whether two copies of a flow are the same for sync purposes. Contexts are not
 * synced yet, so which one a flow sits in does not count as a difference.
 */
export function isSameSyncedFlow(a: Flow, b: Flow): boolean {
  const comparable = (flow: Flow) => {
    const { contextId: _contextId, ...rest } = toSyncedDefinition(flow);
    return JSON.stringify(sortKeys(rest));
  };
  return comparable(a) === comparable(b);
}

/** Record keys allow a narrow character set; flow ids become record keys. */
const RECORD_KEY = /^(?!\.{1,2}$)[A-Za-z0-9._:~-]{1,512}$/;

export class PersonalSpace {
  readonly uri: string;

  constructor(private readonly session: PersonalSpaceSession) {
    this.uri = `at:space/${session.did}/${PERSONAL_SPACE_TYPE}/self`;
  }

  /** Every readable flow in the Space. Unreadable records are counted, not thrown. */
  async list(): Promise<{ flows: SyncedFlow[]; skipped: number }> {
    const flows: SyncedFlow[] = [];
    let skipped = 0;
    let cursor: string | undefined;
    do {
      const params = new URLSearchParams({
        space: this.uri,
        repo: this.session.did,
        collection: SYNCED_FLOW_COLLECTION,
        limit: '100',
        ...(cursor ? { cursor } : {}),
      });
      let page: { records?: Array<{ rkey: string; value: unknown }>; cursor?: string };
      try {
        page = await this.call(`com.atproto.space.listRecords?${params}`);
      } catch (err) {
        // Nothing has been saved yet: the Space is created on first save.
        if (err instanceof PersonalSpaceError && /^(Space|Repo)NotFound$/.test(err.code)) break;
        throw err;
      }
      for (const { rkey, value } of page.records ?? []) {
        const parsed = parseSyncedFlowRecord(rkey, value);
        if (parsed) flows.push(parsed);
        else skipped += 1;
      }
      cursor = page.cursor;
    } while (cursor);
    return { flows, skipped };
  }

  /** Save (or overwrite) a flow, creating the Space the first time. */
  async save(flow: Flow, savedAt = new Date().toISOString()): Promise<void> {
    if (!RECORD_KEY.test(flow.id)) {
      throw new PersonalSpaceError('InvalidFlowId', `"${flow.name}" has an id that can't be synced.`);
    }
    const write = () =>
      this.call('com.atproto.space.putRecord', {
        space: this.uri,
        repo: this.session.did,
        collection: SYNCED_FLOW_COLLECTION,
        rkey: flow.id,
        record: {
          $type: SYNCED_FLOW_COLLECTION,
          name: flow.name.slice(0, 256),
          definition: JSON.stringify(toSyncedDefinition(flow)),
          savedAt,
        },
      });
    try {
      await write();
    } catch (err) {
      if (!(err instanceof PersonalSpaceError) || err.code !== 'SpaceNotFound') throw err;
      await this.create();
      await write();
    }
  }

  async remove(flowId: string): Promise<void> {
    await this.call('com.atproto.space.deleteRecord', {
      space: this.uri,
      repo: this.session.did,
      collection: SYNCED_FLOW_COLLECTION,
      rkey: flowId,
    });
  }

  private async create(): Promise<void> {
    try {
      await this.call('com.atproto.space.createSpace', {
        spaceType: PERSONAL_SPACE_TYPE,
        skey: 'self',
        // Only the account itself, and apps it authorizes, can read the Space.
        policy: { $type: 'com.atproto.personalspace.policy' },
      });
    } catch (err) {
      // Another device got there first.
      if (!(err instanceof PersonalSpaceError) || err.code !== 'SpaceAlreadyExists') throw err;
    }
  }

  private async call<T>(method: string, body?: unknown): Promise<T> {
    const res = await this.session.fetchHandler(
      `/xrpc/${method}`,
      body === undefined
        ? undefined
        : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
    );
    const json = (await res.json().catch(() => undefined)) as
      | (T & { error?: string; message?: string })
      | undefined;
    if (!res.ok) {
      throw new PersonalSpaceError(
        json?.error ?? `HTTP${res.status}`,
        json?.message ?? `Your PDS answered ${res.status}.`,
      );
    }
    return json as T;
  }
}

/** Trust boundary: any app the user authorized could have written this record. */
export function parseSyncedFlowRecord(rkey: string, value: unknown): SyncedFlow | null {
  const record = value as { definition?: unknown; savedAt?: unknown } | null;
  if (typeof record?.definition !== 'string') return null;
  let definition: unknown;
  try {
    definition = JSON.parse(record.definition);
  } catch {
    return null;
  }
  if (!definition || typeof definition !== 'object') return null;
  const parsed = parseFlow({ ...definition, id: rkey, active: false });
  if (!parsed.ok) return null;
  return { flow: parsed.data, savedAt: typeof record.savedAt === 'string' ? record.savedAt : '' };
}
