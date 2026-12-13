import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ServerContext } from './context.js';
import { Journal, journalWrite } from './journal.js';
import { PERMISSIVE_POLICY } from './policy.js';
import { clientName, SESSION_ID } from './session.js';
import { listWrites } from './tools/list_writes.js';

let vault: string;
const BIG = { maxBytes: 1e9, maxEntries: 1e6 };

beforeEach(async () => {
  vault = await mkdtemp(join(tmpdir(), 'seekstone-session-'));
});
afterEach(async () => {
  await rm(vault, { recursive: true, force: true });
});

describe('session (SHA-654)', () => {
  it('is 8 lowercase hex characters', () => {
    expect(SESSION_ID).toMatch(/^[0-9a-f]{8}$/);
  });

  it('reads the client name, or null when there is none', () => {
    expect(clientName({ name: 'claude-ai' })).toBe('claude-ai');
    expect(clientName(undefined)).toBeNull();
    expect(clientName({})).toBeNull();
    expect(clientName({ name: '' })).toBeNull();
    expect(clientName({ name: '  ' })).toBeNull();
    expect(clientName({ name: 7 })).toBeNull();
  });

  it('stamps journal rows with the session and the client set so far, and filters by session', async () => {
    const a = await Journal.open(vault, BIG);
    expect(a.session).toBe(SESSION_ID);
    await journalWrite({ journal: a }, 't', 'a.md', null, 'x'); // before initialize
    a.setClient('claude-ai');
    await journalWrite({ journal: a }, 't', 'a.md', 'x', 'y');
    const b = await Journal.open(vault, BIG, { session: '0badcafe' });
    await journalWrite({ journal: b }, 't', 'b.md', null, 'z');
    await a.refresh(); // reads b's row from the manifest
    expect(a.list().total).toBe(3);

    // list_writes: "current" is this process's session; any other id is taken as given.
    const ctx = { journal: a, policy: PERMISSIVE_POLICY } as unknown as ServerContext;
    expect(listWrites(ctx, { session: 'current' })).toMatchObject({
      writes: [
        { seq: 2, session: SESSION_ID, client: 'claude-ai' },
        { seq: 1, session: SESSION_ID, client: null },
      ],
      total: 2,
    });
    expect(listWrites(ctx, { session: '0badcafe' })).toMatchObject({
      writes: [{ seq: 3, session: '0badcafe', client: null }],
      total: 1,
    });
  });
});
