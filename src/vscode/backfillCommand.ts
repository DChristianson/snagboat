import * as vscode from 'vscode';
import { DayStats } from '../backfill/merge';
import { CoreClient } from '../core/service/client';

export interface BackfillDeps {
  core: CoreClient;
  /** Reloads every in-memory view of the log after the core has rewritten it. */
  reload: () => Promise<void>;
  output: vscode.OutputChannel;
}

function describe(s: DayStats): string {
  const parts = [`${s.modelCalls} model calls, ${s.unlinkedCalls} unlinked`, `${s.toolCalls} tool calls`, `${s.turnEnds} turn ends`];
  if (s.retiredMetrics) parts.push(`${s.retiredMetrics} old Copilot metric events`);
  return parts.join(' · ');
}

const sum = (list: DayStats[], key: keyof DayStats) => list.reduce((n, s) => n + s[key], 0);
const fmt = (n: number) => n.toLocaleString();

/**
 * Snagboat: Backfill Sessions from Transcripts. Re-reads the session logs the
 * chosen days' events came from and rewrites those days, so history logged by
 * older builds gets turns, turn ends, and tool calls (see docs/roadmap.md).
 * The core
 * does it (maintenance.ts); this shows its dry run and asks before it writes.
 */
export async function runBackfill(deps: BackfillDeps): Promise<void> {
  const { core, output } = deps;
  const failed = (err: unknown) => void vscode.window.showErrorMessage(`Snagboat: backfill failed: ${err instanceof Error ? err.message : String(err)}`);
  let candidates;
  try {
    candidates = await core.backfillDays();
  } catch (err) {
    return failed(err);
  }
  if (candidates.length === 0) {
    vscode.window.showInformationMessage('Snagboat: no logged days come from transcripts or session logs, so there is nothing to backfill.');
    return;
  }

  const picks = await vscode.window.showQuickPick(
    candidates.map((c) => ({ label: c.day, description: describe(c.stats), picked: c.needed, candidate: c })),
    { canPickMany: true, title: 'Backfill sessions: choose days to re-read', placeHolder: 'Days with unlinked calls, no tool calls or turn ends, or old Copilot metric events are selected' }
  );
  if (!picks || picks.length === 0) return;
  const chosen = picks.map((p) => p.candidate.day);

  let plan;
  try {
    plan = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Snagboat: re-reading transcripts…' }, () => core.backfill(chosen, false));
  } catch (err) {
    return failed(err);
  }
  const moved = plan.days.filter((d) => !d.chosen);

  const before = plan.days.map((d) => d.before);
  const after = plan.days.map((d) => d.after);
  const linked = (list: DayStats[]) => sum(list, 'modelCalls') - sum(list, 'unlinkedCalls');
  output.appendLine(`Backfill dry run, ${new Date().toLocaleString()}:`);
  for (const d of plan.days) output.appendLine(`  ${d.day}${d.chosen ? '' : ' (receives misfiled events)'}  before: ${describe(d.before)}\n              after:  ${describe(d.after)}`);
  if (plan.missing.length) {
    output.appendLine(`  Source files no longer on disk (their events are kept as they are):`);
    for (const f of plan.missing) output.appendLine(`    ${f}`);
  }
  output.show(true);

  const detail = [
    `Model calls linked to a prompt: ${fmt(linked(before))} → ${fmt(linked(after))} (of ${fmt(sum(after, 'modelCalls'))})`,
    `Tool calls: ${fmt(sum(before, 'toolCalls'))} → ${fmt(sum(after, 'toolCalls'))}`,
    `Turn ends: ${fmt(sum(before, 'turnEnds'))} → ${fmt(sum(after, 'turnEnds'))}`,
    `Tokens: ${fmt(sum(before, 'tokens'))} → ${fmt(sum(after, 'tokens'))}`,
    moved.length ? `${moved.length} more day(s) receive events an older version filed under the wrong day.` : '',
    plan.missing.length ? `${plan.missing.length} source file(s) are gone; their events stay as they are.` : '',
    plan.losesText ? 'snagboat.captureContent is off, so stored prompts and reply excerpts on these days will be removed.' : '',
    'Details are in the Snagboat output channel.',
  ]
    .filter(Boolean)
    .join('\n');
  const choice = await vscode.window.showInformationMessage(`Backfill ${chosen.length} day(s)?`, { modal: true, detail }, 'Backfill');
  if (choice !== 'Backfill') return;

  try {
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Snagboat: backfilling…' }, () => core.backfill(chosen, true));
  } catch (err) {
    // Earlier days may have changed; the core says so on the feed, and the window reloads.
    return failed(err);
  }
  await deps.reload();
  const summary = `backfilled ${chosen.length} day(s)${moved.length ? `, and moved misfiled events to ${moved.length} more` : ''}`;
  output.appendLine(`Snagboat ${summary}.`);
  vscode.window.showInformationMessage(`Snagboat: ${summary}.`);
}
