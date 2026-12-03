import { CaptureLimits, NormalizedEvent } from '@snagboat/schema';
import { dayStats, DayStats, isRetiredCopilotMetric, relabelShellCalls, sourceFileOf } from '../../backfill/merge';
import { planBackfill } from '../../backfill/rebuild';
import { ResponseLog } from '../../heuristics/responses';
import { EventLog } from '../eventLog';
import { hasCapturedText, withoutCapturedText } from '../excerpt';
import { oldestKeptDay } from '../retention';
import { workspaceStoreDir } from '../userStore';
import { retentionPolicyFor, StoreWriter } from './storeWriter';

/**
 * Rewrites of a workspace's stored days, done by the core for every front door (VS Code's
 * commands, the CLI): backfill from transcripts, relabelling shell calls, removing captured text,
 * and clearing the log (snagboat-79f.16). Each runs inside StoreWriter.rewrite, so nothing else is
 * written meanwhile. Backfill and relabel are worked out again when applied, from the days as they
 * are then, so nothing is kept between a dry run and the write.
 */

export interface BackfillDay {
  day: string;
  stats: DayStats;
  /** It has unlinked calls, no tool calls or turn ends, or old Copilot metric events. */
  needed: boolean;
}

export interface BackfillResult {
  applied: boolean;
  /** Every day rewritten (or that would be), newest first; chosen: asked for, not one that receives misfiled events. */
  days: Array<{ day: string; chosen: boolean; before: DayStats; after: DayStats }>;
  /** Source files no longer on disk: their events are kept as they are. */
  missing: string[];
  /** captureContent is off, so stored prompts and reply excerpts on these days are removed. */
  losesText: boolean;
}

export interface RelabelResult {
  applied: boolean;
  days: number;
  calls: number;
}

/** What a backfill stores: the project's capture settings. */
export interface CaptureSettings {
  captureContent: boolean;
  limits: CaptureLimits;
}

function needsBackfill(events: NormalizedEvent[], s: DayStats): boolean {
  const prompts = events.some((e) => e.kind === 'user_prompt');
  const claudeCalls = events.some((e) => e.agent === 'claude-code' && e.kind === 'turn_stop' && e.tokens);
  return s.unlinkedCalls > 0 || s.retiredMetrics > 0 || (claudeCalls && s.toolCalls === 0) || (prompts && s.turnEnds === 0);
}

const canBackfill = (events: NormalizedEvent[]) => events.some((e) => sourceFileOf(e) || isRetiredCopilotMetric(e));

export class StoreMaintenance {
  constructor(
    private readonly home: string,
    private readonly writer: StoreWriter,
    private readonly now: () => number = Date.now
  ) {}

  private log(workspace: string): EventLog {
    return new EventLog(workspaceStoreDir(this.home, workspace), { workspace });
  }

  /** The days a backfill can re-read, newest first. */
  async backfillDays(workspace: string): Promise<BackfillDay[]> {
    const log = this.log(workspace);
    const out: BackfillDay[] = [];
    for (const day of (await log.listDays()).reverse()) {
      const events = await log.readDay(day);
      if (!canBackfill(events)) continue;
      const stats = dayStats(events);
      out.push({ day, stats, needed: needsBackfill(events, stats) });
    }
    return out;
  }

  /** Re-reads the days' sources and, with apply, rewrites them; else says what would change. */
  async backfill(workspace: string, days: string[], capture: CaptureSettings, apply: boolean): Promise<BackfillResult> {
    const log = this.log(workspace);
    const chosen = new Map<string, NormalizedEvent[]>();
    for (const day of days) {
      const events = await log.readDay(day);
      if (canBackfill(events)) chosen.set(day, events);
    }
    const rawDays = Math.max(1, Math.floor(retentionPolicyFor(this.home, workspace).rawDays));
    const oldestRawDay = oldestKeptDay(new Date(this.now()).toISOString().slice(0, 10), rawDays);
    const plan = await planBackfill(log, chosen, { captureContent: capture.captureContent, limits: capture.limits, oldestRawDay });
    if (apply && plan.days.length > 0) {
      await this.writer.rewrite(workspace, async (store) => {
        for (const d of plan.days) await store.log.rewriteDay(d.day, (current) => plan.merge(d.day, current), { create: true });
      });
    }
    return {
      applied: apply,
      days: plan.days.map((d) => ({ day: d.day, chosen: d.chosen, before: d.stats, after: d.after })),
      missing: plan.rebuilt.missing,
      losesText: !capture.captureContent && plan.days.some((d) => d.events.some((e) => (e.textExcerpt || e.promptText) && sourceFileOf(e))),
    };
  }

  /** Gives past shell calls the shell categories in use (the caller has loaded them); without apply, counts them. */
  async relabel(workspace: string, apply: boolean): Promise<RelabelResult> {
    const count = async (log: EventLog) => {
      const days: string[] = [];
      let calls = 0;
      for (const day of await log.listDays()) {
        const { changed } = relabelShellCalls(await log.readDay(day));
        if (changed === 0) continue;
        days.push(day);
        calls += changed;
      }
      return { days, calls };
    };
    const found = apply
      ? await this.writer.rewrite(workspace, async (store) => {
          const c = await count(store.log);
          for (const day of c.days) await store.log.rewriteDay(day, (current) => relabelShellCalls(current).events);
          return c;
        })
      : await count(this.log(workspace));
    return { applied: apply, days: found.days.length, calls: found.calls };
  }

  /** Removes captured text from every event; how many days had some. */
  removeEventText(workspace: string): Promise<number> {
    return this.writer.rewrite(workspace, async (store) => {
      let days = 0;
      for (const day of await store.log.listDays()) {
        if (!(await store.log.readDay(day)).some(hasCapturedText)) continue;
        await store.log.rewriteDay(day, (events) => events.map(withoutCapturedText));
        days += 1;
      }
      return days;
    });
  }

  /** Deletes the workspace's events, daily totals and finding responses. Checkpoints and record files stay. */
  clear(workspace: string): Promise<void> {
    return this.writer.rewrite(workspace, async (store) => {
      await store.aggregates.clear();
      await store.log.clear();
      if ((await store.log.listDays()).length > 0) throw new Error("some days couldn't be deleted");
      await new ResponseLog(store.dir).clear();
    });
  }
}
