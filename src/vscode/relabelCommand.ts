import * as vscode from 'vscode';
import { CoreClient } from '../core/service/client';

export interface RelabelDeps {
  core: CoreClient;
  /** Reloads every in-memory view of the log after the core has rewritten it. */
  reload(): Promise<void>;
}

/** Snagboat: Relabel Shell Calls. Has the core count first, asks, then has it rewrite only the days that change. */
export async function runRelabel(deps: RelabelDeps): Promise<void> {
  const failed = (err: unknown) => void vscode.window.showErrorMessage(`Snagboat: relabelling failed: ${err instanceof Error ? err.message : String(err)}`);
  let done;
  try {
    const { calls, days } = await deps.core.relabel(false);
    if (calls === 0) {
      void vscode.window.showInformationMessage("Snagboat: this workspace's shell calls already match the shell categories in use.");
      return;
    }
    const choice = await vscode.window.showInformationMessage(
      `Relabel ${calls.toLocaleString()} shell call${calls === 1 ? '' : 's'} over ${days} day${days === 1 ? '' : 's'}?`,
      { modal: true, detail: "Past shell calls in this workspace's log get the shell categories in use now. Other workspaces keep their own labels until you relabel there." },
      'Relabel'
    );
    if (choice !== 'Relabel') return;
    done = await deps.core.relabel(true);
  } catch (err) {
    return failed(err);
  }
  await deps.reload();
  void vscode.window.showInformationMessage(`Snagboat: relabelled ${done.calls.toLocaleString()} shell call${done.calls === 1 ? '' : 's'}.`);
}
