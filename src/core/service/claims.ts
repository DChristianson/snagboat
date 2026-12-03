import * as fs from 'fs';
import * as path from 'path';
import { isProcessAlive } from '../processes';

/**
 * A process's claim on a workspace's folder in the per-user store
 * (docs/design/handoff-3c.md, 3c-2): while it writes there, the core must not
 * write there too, or one's retention and rewrites could lose the other's
 * events. It writes writer.json with its pid; the core spools events for a
 * claimed workspace instead (eventSpool.ts) and ingests them once the claim is
 * gone. A claim whose process has exited counts as gone.
 *
 * Nothing claims a folder now: the core makes every write, rewrites of days
 * included (maintenance.ts). It still honors claims, since a window of an
 * earlier Snagboat may run beside a newer core. One with `hold` is a client
 * window rewriting days; it reads no transcripts, so nothing the core spools
 * meanwhile is dropped. One without is an older window writing the folder
 * itself, collecting its own project's hooks.
 */

export const CLAIM_FILE = 'writer.json';

export interface Claim {
  pid: number;
  since: string;
  /** A client window holding the folder for a rewrite, not one that collects and writes it. */
  hold?: boolean;
}

function readClaim(storeDir: string): Claim | undefined {
  try {
    const claim = JSON.parse(fs.readFileSync(path.join(storeDir, CLAIM_FILE), 'utf8')) as Claim;
    return Number.isInteger(claim.pid) ? claim : undefined;
  } catch {
    return undefined;
  }
}

/** Claims the workspace's folder for this process (atomic write; a later window's claim replaces an earlier one). */
export function claimWorkspace(storeDir: string, pid = process.pid, opts: { hold?: boolean } = {}): void {
  fs.mkdirSync(storeDir, { recursive: true });
  const file = path.join(storeDir, CLAIM_FILE);
  const temp = `${file}.${pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({ pid, since: new Date().toISOString(), ...(opts.hold ? { hold: true } : {}) } satisfies Claim) + '\n');
  fs.renameSync(temp, file);
}

/** Removes the claim if it's still this process's. Synchronous, so it completes during deactivate. */
export function releaseClaim(storeDir: string, pid = process.pid): void {
  if (readClaim(storeDir)?.pid === pid) fs.rmSync(path.join(storeDir, CLAIM_FILE), { force: true });
}

/** The live process's claim on the folder, if any. */
export function claimOf(storeDir: string): Claim | undefined {
  const claim = readClaim(storeDir);
  return claim && isProcessAlive(claim.pid) ? claim : undefined;
}

/** The pid of the live process that claims the folder, if any. */
export function claimedBy(storeDir: string): number | undefined {
  return claimOf(storeDir)?.pid;
}
