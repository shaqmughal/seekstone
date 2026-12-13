#!/usr/bin/env node
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { AuditLog, resolveAuditConfig } from './audit.js';
import { helpText, initHelpText, parseCliIntent } from './cli-args.js';
import type { ServerContext } from './context.js';
import { setDirSyncLog } from './dir-sync.js';
import { dispatch } from './dispatch.js';
import { flagWarnings, normalizeEnv } from './env.js';
import { buildIndex, logBuildProgress } from './index/build.js';
import { parseInitArgs, runInit } from './init.js';
import { resolveInstructions } from './instructions.js';
import { Journal, resolveJournalConfig } from './journal.js';
import { createLogger } from './log.js';
import { parseWritePolicy, readScopeWalk } from './policy.js';
import { installProcessGuards } from './process-guards.js';
import { scopeWarnings } from './scope-warnings.js';
import { materializeBundledModel } from './semantic/bundled-model.js';
import { resolveSemanticConfig } from './semantic/config.js';
import { Semantic } from './semantic/state.js';
import { clientName, SESSION_ID } from './session.js';
import { HISTORY_OFF_MESSAGE, historyCrossesLink } from './symlinks.js';
import { visibleTools } from './tool-list.js';
import { startWatcher } from './watcher.js';

// Inlined at build time by tsup (see tsup.config.ts); falls back in tsx dev.
declare const __SEEKSTONE_VERSION__: string;
const VERSION = typeof __SEEKSTONE_VERSION__ === 'string' ? __SEEKSTONE_VERSION__ : '0.0.0-dev';

// CLI subcommands / flags exit before any server setup, printing to stdout
// (these are explicit invocations, not the MCP stdio session).
const intent = parseCliIntent(process.argv.slice(2));
if (intent === 'version') {
  process.stdout.write(`${VERSION}\n`);
  process.exit(0);
}
if (intent === 'help') {
  process.stdout.write(`${helpText(VERSION)}\n`);
  process.exit(0);
}
if (intent === 'init-help') {
  process.stdout.write(`${initHelpText(VERSION)}\n`);
  process.exit(0);
}
if (intent === 'init') {
  const result = await runInit(parseInitArgs(process.argv.slice(3)), {
    env: process.env,
    platform: process.platform,
    timestamp: new Date().toISOString().replace(/[:.]/g, '-'),
    cwd: process.cwd(),
  });
  process.stdout.write(`${result.output.join('\n')}\n`);
  process.exit(result.exitCode);
}
if (intent === 'fetch-model') {
  const { runFetchModel } = await import('./semantic/fetch-model.js');
  const { homedir } = await import('node:os');
  const result = await runFetchModel({
    env: process.env,
    homedir: homedir(),
    argv: process.argv.slice(3),
  });
  process.stdout.write(`${result.output.join('\n')}\n`);
  process.exit(result.exitCode);
}

// Drop unfilled `${user_config.*}` placeholders from a .mcpb install before
// anything reads the environment, the logger included (SHA-633). Then flag
// any on/off setting with a value we don't recognize.
const envWarnings = [...normalizeEnv(process.env), ...flagWarnings(process.env)];
const log = createLogger();
for (const w of envWarnings) log.warn(w);
setDirSyncLog(log);

// Long-lived stdio session: keep the server alive (and its in-memory index)
// on a stray unhandled rejection rather than crashing the user's session.
installProcessGuards(log);

const rawVaultRoot = process.env.SEEKSTONE_VAULT;
if (!rawVaultRoot) {
  log.error('SEEKSTONE_VAULT env var is required');
  process.exit(1);
}
// Normalize once so the containment guard (vault-path.ts) compares against a
// canonical absolute path — a relative or trailing-slash SEEKSTONE_VAULT must
// not weaken the prefix boundary.
const vaultRoot = resolve(rawVaultRoot);

const policy = parseWritePolicy(process.env);
if (policy.readOnly) log.info('read-only mode', { env: 'SEEKSTONE_READ_ONLY' });
if (policy.writeGlobs) log.info('write paths scoped', { globs: policy.writeGlobs });
if (policy.readGlobs) log.info('read paths scoped', { globs: policy.readGlobs });

log.info('building index', { vault: vaultRoot });
const { index, notes, backlinks, attachments, unresolved, buildMs } = await buildIndex(
  vaultRoot,
  readScopeWalk(policy),
  (e) => logBuildProgress(log, e),
);
log.info('index ready', { notes: notes.size, buildMs });

const ctx: ServerContext = {
  vaultRoot,
  index,
  notes,
  generation: 0,
  backlinks,
  attachments,
  unresolved,
  policy,
};

// Write journal: pre-images under <vault>/.seekstone/history so every write
// is reversible via undo_write. Read-only mode never writes, so it never
// journals either — the journal is only opened when writes are possible.
const journalCfg = resolveJournalConfig(process.env);
// Write history must be a real folder in the vault: if any part of it is a
// symlink, history is off for the session, loudly, before anything is created
// through the link (SHA-575). Writes still work but can't be undone.
const historyLinked = Boolean(journalCfg) && !policy.readOnly && historyCrossesLink(vaultRoot);
if (historyLinked) {
  ctx.historyOffReason = HISTORY_OFF_MESSAGE;
  log.error(HISTORY_OFF_MESSAGE);
} else if (journalCfg && !policy.readOnly) {
  try {
    ctx.journal = await Journal.open(vaultRoot, journalCfg, { log, session: SESSION_ID });
    log.info('write journal ready', {
      entries: ctx.journal.list({ limit: 1 }).total,
      maxBytes: journalCfg.maxBytes,
    });
  } catch (err) {
    // A journal that cannot be opened means writes cannot be made reversible;
    // fail loudly rather than silently run without undo.
    log.error(`write journal failed to open: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
} else if (!journalCfg) {
  log.info('write journal disabled', { env: 'SEEKSTONE_HISTORY' });
}

// Audit log: one JSONL record per write-tool call. Opt-in; an unwritable
// path fails boot because an unauditable write must never pass silently.
const auditCfg = resolveAuditConfig(process.env);
if (auditCfg) {
  try {
    ctx.audit = AuditLog.open(auditCfg, { session: SESSION_ID });
    log.info('audit log ready', { file: auditCfg.path, maxBytes: auditCfg.maxBytes });
  } catch (err) {
    log.error(
      `audit log ${auditCfg.path} is not writable: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }
}

const semanticCfg = resolveSemanticConfig(process.env, homedir());
if (semanticCfg) {
  try {
    // The semantic .mcpb variant ships the model as shards inside the bundle;
    // reassemble them into the fetch-model location first (disk-only, pinned
    // hashes — see semantic/bundled-model.ts). No-op for every other install.
    await materializeBundledModel(semanticCfg, process.env.SEEKSTONE_BUNDLED_MODEL_DIR, { log });
    // Model load is fast (~30 MB read); the index build continues in the
    // background — semantic queries report progress until it finishes.
    ctx.semantic = await Semantic.start(ctx, semanticCfg, { log });
    log.info('semantic search enabled', {
      model: ctx.semantic.embedder.id,
      dim: ctx.semantic.embedder.dim,
      notes: notes.size,
    });
  } catch (err) {
    // The user enabled the feature explicitly — a broken setup fails loudly.
    log.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

const watcher = startWatcher(ctx, log);

// Read-scope sanity checks (SHA-291 D1/D4). Off the boot path: warnings only.
void scopeWarnings(vaultRoot, policy)
  .then((warnings) => {
    for (const w of warnings) log.warn(w);
  })
  .catch(() => {});
// Exit handlers must stay synchronous — kick off the close; nothing awaits it.
process.on('exit', () => void watcher.stop());

const instructions = resolveInstructions(process.env, vaultRoot, log);

const server = new Server(
  { name: 'seekstone', version: VERSION },
  { capabilities: { tools: {} }, instructions },
);

// Journal rows and audit records name the client from here on; before the
// handshake completes, and for a client that sent no name, it is null.
server.oninitialized = () => {
  const client = clientName(server.getClientVersion());
  ctx.journal?.setClient(client);
  ctx.audit?.setClient(client);
};

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: visibleTools(ctx.policy),
}));

server.setRequestHandler(CallToolRequestSchema, async (req): Promise<CallToolResult> => {
  const { name, arguments: args } = req.params;
  return dispatch(ctx, name, args, log);
});

const transport = new StdioServerTransport();
await server.connect(transport);
log.info('ready', { tools: visibleTools(ctx.policy).length, transport: 'stdio' });

process.stderr.write(
  `seekstone: add to Claude Desktop:\n${JSON.stringify(
    {
      mcpServers: {
        seekstone: {
          command: 'npx',
          args: ['-y', 'seekstone'],
          env: { SEEKSTONE_VAULT: vaultRoot },
        },
      },
    },
    null,
    2,
  )}\n`,
);
