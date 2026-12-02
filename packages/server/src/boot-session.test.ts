import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { contentHash } from './content-hash.js';

// SHA-654: two real server processes on one vault, each with its own session
// and the client name from `initialize` on its manifest rows and audit records.

const serverDir = dirname(dirname(fileURLToPath(import.meta.url)));
let base: string;
const vault = () => join(base, 'vault');
const hist = () => join(vault(), '.seekstone', 'history');

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'seekstone-boot-session-'));
  mkdirSync(join(hist(), 'blobs'), { recursive: true });
  mkdirSync(join(vault(), 'notes'));
  writeFileSync(join(vault(), 'notes', 'a.md'), 'a\n');
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

/** Boot the server as an MCP client named `name`; returns a tool caller. */
async function boot(name: string) {
  const env = Object.entries(process.env).filter(
    (e): e is [string, string] => !e[0].startsWith('SEEKSTONE_') && e[1] !== undefined,
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', 'src/index.ts'],
    cwd: serverDir,
    env: { ...Object.fromEntries(env), SEEKSTONE_VAULT: vault(), SEEKSTONE_AUDIT_FILE: audit() },
    stderr: 'ignore',
  });
  const client = new Client({ name, version: '0' });
  await client.connect(transport);
  const call = async (tool: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name: tool, arguments: args });
    const text = (res.content as { text: string }[])[0]?.text ?? '';
    if (res.isError) throw new Error(text);
    return tool === 'list_writes' ? JSON.parse(text) : text;
  };
  return { call, close: () => client.close() };
}

const audit = () => join(base, 'audit.jsonl');
const jsonl = (path: string): Record<string, unknown>[] =>
  readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
const stamps = (path: string) => jsonl(path).map((r) => [r.session, r.client]);
const manifest = () => join(hist(), 'manifest.jsonl');

it('stamps each process with its own session and client, and list_writes filters by it (SHA-654)', async () => {
  // A row from before sessions were recorded: notes/b.md went from 'old' to 'b'.
  writeFileSync(join(hist(), 'blobs', contentHash('old\n')), 'old\n');
  writeFileSync(join(vault(), 'notes', 'b.md'), 'b\n');
  const files = [
    { path: 'notes/b.md', preHash: contentHash('old\n'), postHash: contentHash('b\n') },
  ];
  writeFileSync(
    manifest(),
    `${JSON.stringify({ seq: 1, ts: '2026-01-01T00:00:00.000Z', tool: 'append_note', files })}\n`,
  );

  const first = await boot('session-test');
  let one: unknown;
  try {
    await first.call('append_note', { path: 'notes/a.md', content: 'one' });
    await first.call('append_note', { path: 'notes/a.md', content: 'two' });
    one = jsonl(manifest())[1]?.session;
    expect(one).toMatch(/^[0-9a-f]{8}$/);
    const named = [one, 'session-test'];
    expect(stamps(manifest())).toEqual([[undefined, undefined], named, named]);
    expect(stamps(audit())).toEqual([named, named]);
    const legacy = (await first.call('list_writes')).writes[2];
    expect(legacy).toMatchObject({ seq: 1, session: null, client: null });
  } finally {
    await first.close();
  }

  // A client that sends an empty name gets client: null.
  const second = await boot('');
  try {
    await second.call('append_note', { path: 'notes/a.md', content: 'three' });
    const two = jsonl(manifest())[3]?.session;
    expect(two).toMatch(/^[0-9a-f]{8}$/);
    expect(two).not.toBe(one);
    expect(stamps(manifest())[3]).toEqual([two, null]);
    const current = await second.call('list_writes', { session: 'current' });
    expect([current.writes.map((w: { seq: number }) => w.seq), current.total]).toEqual([[4], 1]);
    const other = await second.call('list_writes', { session: one, limit: 1 });
    expect(other.writes).toMatchObject([{ seq: 3, session: one, client: 'session-test' }]);
    expect(other.total).toBe(2);

    // The old row can still be undone by seq.
    await second.call('undo_write', { seq: 1 });
    expect(readFileSync(join(vault(), 'notes', 'b.md'), 'utf8')).toBe('old\n');
    expect(stamps(audit()).at(-1)).toEqual([two, null]);
  } finally {
    await second.close();
  }
}, 60_000);
