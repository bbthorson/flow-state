import { readFileSync } from 'node:fs';
import type { Flow } from '@flowstate/core';
import { describe, expect, it } from 'vite-plus/test';
import {
  isSameSyncedFlow,
  parseSyncedFlowRecord,
  PERSONAL_SPACE_SCOPE,
  PersonalSpace,
  SYNCED_FLOW_COLLECTION,
  toSyncedDefinition,
} from './personal-space';

const flow: Flow = {
  id: 'flow-1',
  contextId: 'work',
  name: 'Low battery',
  trigger: {
    eventType: 'device.battery.changed',
    where: [{ field: 'event.payload.level', operator: 'lte', value: '0.2' }],
    config: { level: 0.2 },
  },
  inputs: [],
  steps: [
    {
      kind: 'condition',
      id: 'c',
      assertions: [{ field: 'time.hour', value: '9' }],
      then: [{ kind: 'variable', id: 'v', name: 'token', secret: true, value: 'hunter2' }],
    },
  ],
  active: true,
  dryRun: false,
  executionTarget: 'device',
  createdAt: '2026-12-24T00:00:00.000Z',
};

/** A PDS holding one account's Personal Space, with just the behavior the client relies on. */
function fakePds() {
  const records = new Map<string, unknown>();
  const calls: string[] = [];
  let exists = false;
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  return {
    records,
    calls,
    did: 'did:plc:me',
    async fetchHandler(path: string, init?: RequestInit) {
      const url = new URL(path, 'https://pds.test');
      const method = url.pathname.split('.').pop()!;
      calls.push(method);
      const body = init?.body ? JSON.parse(init.body as string) : {};
      if (method === 'createSpace') {
        exists = true;
        return reply(200, { space: 'x' });
      }
      if (!exists) return reply(400, { error: 'SpaceNotFound', message: 'Space not found' });
      if (method === 'putRecord') records.set(body.rkey, body.record);
      if (method === 'deleteRecord') records.delete(body.rkey);
      if (method !== 'listRecords') return reply(200, {});
      // One record per page, to exercise the cursor.
      const at = Number(url.searchParams.get('cursor') ?? 0);
      const all = [...records].map(([rkey, value]) => ({ rkey, value }));
      return reply(200, { records: all.slice(at, at + 1), ...(at + 1 < all.length ? { cursor: String(at + 1) } : {}) });
    },
  };
}

describe('PersonalSpace', () => {
  it('reads an account that has never saved as empty', async () => {
    expect(await new PersonalSpace(fakePds()).list()).toEqual({ flows: [], skipped: 0 });
  });

  it('creates the Space on the first save only, and reads every page back', async () => {
    const pds = fakePds();
    const space = new PersonalSpace(pds);
    await space.save(flow);
    await space.save({ ...flow, id: 'flow-2' });
    expect(pds.calls).toEqual(['putRecord', 'createSpace', 'putRecord', 'putRecord']);

    const { flows } = await space.list();
    expect(flows.map((f) => f.flow.id)).toEqual(['flow-1', 'flow-2']);
    expect(flows[0].flow.trigger.config).toEqual({ level: 0.2 });
    expect(isSameSyncedFlow(flow, flows[0].flow)).toBe(true);

    await space.remove('flow-1');
    expect([...pds.records.keys()]).toEqual(['flow-2']);
  });

  it('counts unreadable records without losing the good ones', async () => {
    const pds = fakePds();
    const space = new PersonalSpace(pds);
    await space.save(flow);
    pds.records.set('broken', { definition: '{"name":' });
    const result = await space.list();
    expect(result.flows).toHaveLength(1);
    expect(result.skipped).toBe(1);
  });

  it('refuses ids that are not valid record keys', async () => {
    await expect(new PersonalSpace(fakePds()).save({ ...flow, id: 'a/b' })).rejects.toThrow(/can't be synced/);
  });
});

describe('synced flow records', () => {
  it('never carry secret values, even in branches, or whether the flow is active', () => {
    const json = JSON.stringify(toSyncedDefinition(flow));
    expect(json).not.toContain('hunter2');
    expect(json).not.toContain('"active"');
  });

  it('arrive switched off, under their record key, whatever the record says', () => {
    const definition = JSON.stringify({ ...flow, id: 'someone-else', active: true });
    const parsed = parseSyncedFlowRecord('flow-1', { definition, savedAt: 'now' });
    expect(parsed?.flow).toMatchObject({ id: 'flow-1', active: false });
  });

  it('notice an edit but not a different context or activation', () => {
    expect(isSameSyncedFlow(flow, { ...flow, active: false, contextId: 'personal' })).toBe(true);
    expect(isSameSyncedFlow(flow, { ...flow, name: 'Renamed' })).toBe(false);
  });
});

it('asks for the same access in code, hosted metadata, and the Space lexicon', () => {
  const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
  expect(read('public/oauth/client-metadata.json').scope).toBe(PERSONAL_SPACE_SCOPE);
  expect(read('packages/core/lexicons/app/flowstate/space/personal.json').defs.main.collections).toContain(
    SYNCED_FLOW_COLLECTION,
  );
  expect(read('packages/core/lexicons/app/flowstate/syncedFlow.json').id).toBe(SYNCED_FLOW_COLLECTION);
});
