import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { ReviewItem } from './engine';
import type { Decision } from './types';

/**
 * Decisions on values, kept per workspace in its folder of the store (docs/design/export.md,
 * "Decisions"), and the review file that asks for them. The caller passes the folder; nothing
 * here knows what an export is.
 *
 * - export-decisions.json: every decision, keyed by decisionId(rule, value), a hash, so the file
 *   never holds the values. A later run asks only about values not decided before.
 * - export-review.json: every value still to confirm, with the values and snippets (so it's in
 *   the store, never in a project), each decision pre-filled with its rule's suggestion. The user
 *   changes what they disagree with, sets "confirmed" to true and runs again; only then does
 *   foldReviewFile move the decisions over. Until then, what they changed is carried into the
 *   next review file.
 */

export const DECISIONS_FILE = 'export-decisions.json';
export const REVIEW_FILE = 'export-review.json';

/** A decision's key: a hash of the rule and the value, never the value. */
export function decisionId(rule: string, value: string): string {
  return crypto.createHash('sha256').update(`${rule}\0${value}`).digest('hex').slice(0, 32);
}

export interface DecisionsFile {
  version: 1;
  decisions: Record<string, { rule: string; decision: Decision; decidedAt: string }>;
}

export interface ReviewFile {
  version: 1;
  /** The project the export was for. */
  project: string;
  createdAt: string;
  help: string;
  /** The user sets this to true: every item's decision is then theirs. */
  confirmed: boolean;
  items: ReviewItem[];
}

const isDecision = (d: unknown): d is Decision => d === 'rewrite' || d === 'keep';

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(`${file} isn't valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Writes a file owner-only, through a temporary file and a rename, so a reader never sees half of it. */
function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temp, file);
}

/** The decisions kept in dir, by id. */
export function loadDecisions(dir: string): Map<string, Decision> {
  const raw = readJson(path.join(dir, DECISIONS_FILE)) as Partial<DecisionsFile> | undefined;
  const out = new Map<string, Decision>();
  for (const [id, d] of Object.entries(raw?.decisions ?? {})) if (d && isDecision(d.decision)) out.set(id, d.decision);
  return out;
}

/** Adds decisions to dir's file (a later one for the same id replaces it). */
export function saveDecisions(dir: string, add: Array<{ id: string; rule: string; decision: Decision }>, now: Date): void {
  if (add.length === 0) return;
  const file = path.join(dir, DECISIONS_FILE);
  const raw = (readJson(file) as Partial<DecisionsFile> | undefined) ?? {};
  const decisions: DecisionsFile['decisions'] = { ...(raw.decisions ?? {}) };
  for (const d of add) decisions[d.id] = { rule: d.rule, decision: d.decision, decidedAt: now.toISOString() };
  writeJson(file, { version: 1, decisions } satisfies DecisionsFile);
}

export const REVIEW_HELP =
  'Every value the filter found and you haven\'t confirmed. "decision" is pre-filled with the rule\'s suggestion; null means you decide. Change what you disagree with to "rewrite" or "keep", fill in the nulls, set "confirmed" to true and run the export again. Decisions are kept (by a hash of the rule and value, never the value), so later exports show only new values. To pre-fill a whole rule, use --rule <rule>=rewrite (or keep), or "export.rules" in ~/.snagboat/config.json; --rewrite-all skips this list and rewrites everything found.';

/**
 * Writes the review file for the pending items, the ones with no suggestion first; returns its
 * path. A decision is what the user changed it to in the last, unconfirmed file (edits, from
 * foldReviewFile), else the rule's suggestion.
 */
export function writeReviewFile(dir: string, project: string, items: ReviewItem[], now: Date, edits: ReadonlyMap<string, Decision | null> = new Map()): string {
  const file = path.join(dir, REVIEW_FILE);
  const filled = items.map((i) => ({ ...i, decision: edits.has(i.id) ? edits.get(i.id)! : i.suggested }));
  // By suggestion, not decision, so an edit doesn't move its item.
  const ordered = [null, 'rewrite', 'keep'].flatMap((s) => filled.filter((i) => i.suggested === s));
  writeJson(file, { version: 1, project, createdAt: now.toISOString(), help: REVIEW_HELP, confirmed: false, items: ordered } satisfies ReviewFile);
  return file;
}

export function reviewFilePath(dir: string): string {
  return path.join(dir, REVIEW_FILE);
}

/**
 * Moves the decisions in dir's review file, once confirmed, into its decisions file. Items still
 * null stay undecided; a decision that's neither "rewrite" nor "keep" is a problem, and ignored.
 * Unconfirmed, nothing moves, and `edits` has what the user changed from the suggestions, for the
 * next writeReviewFile. The review file itself is left for the caller to rewrite or remove. Throws
 * when it isn't valid JSON, so a slip while editing doesn't lose the rest.
 */
export function foldReviewFile(dir: string, now: Date): { folded: number; problems: string[]; edits: Map<string, Decision | null> } {
  const file = path.join(dir, REVIEW_FILE);
  const edits = new Map<string, Decision | null>();
  const raw = readJson(file) as Partial<ReviewFile> | undefined;
  if (!raw) return { folded: 0, problems: [], edits };
  const problems: string[] = [];
  const confirmed = (raw.confirmed as unknown) === true;
  if (raw.confirmed !== undefined && typeof raw.confirmed !== 'boolean') problems.push(`${file}: "confirmed" is ${JSON.stringify(raw.confirmed)}; it takes true or false`);
  const add: Array<{ id: string; rule: string; decision: Decision }> = [];
  for (const item of Array.isArray(raw.items) ? raw.items : []) {
    if (!item || typeof item.id !== 'string' || typeof item.rule !== 'string') continue;
    const d: unknown = item.decision ?? null;
    const valid = isDecision(d) ? d : null;
    if (d !== null && valid === null) problems.push(`${file}: a ${item.rule} item's decision is ${JSON.stringify(d)}; it takes "rewrite" or "keep"`);
    if (confirmed && valid !== null) add.push({ id: item.id, rule: item.rule, decision: valid });
    // Carried over: what isn't the suggestion, so a new suggestion (--rule) still fills the rest.
    else if (d !== (item.suggested ?? null)) edits.set(item.id, valid);
  }
  saveDecisions(dir, add, now);
  return { folded: add.length, problems, edits };
}

export function removeReviewFile(dir: string): void {
  fs.rmSync(path.join(dir, REVIEW_FILE), { force: true });
}
