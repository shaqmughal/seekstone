import { randomBytes } from 'node:crypto';

/**
 * This server process's session ID: 8 lowercase hex characters, made once
 * when the module loads. A session is one run of the server process (SHA-491
 * D1). MCP gives the server no chat ID, and one process can serve many chats.
 * The journal and the audit log stamp it on every row they write.
 */
export const SESSION_ID = randomBytes(4).toString('hex');

/**
 * The client name from the MCP `initialize` handshake, or null when the
 * client sent none (no client info, or an empty name).
 */
export function clientName(info: { name?: unknown } | undefined): string | null {
  const name = info?.name;
  return typeof name === 'string' && name.trim() !== '' ? name : null;
}
