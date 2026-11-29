import { z } from 'zod';
import type { ChalkInstance } from 'chalk';
import { defineCommand, contextArgs, resolveCtx, requireBranch, type Env, type CommandContext } from './define.js';
import {
  fetchRecentRuns,
  fetchRun,
  gatherRunFailures,
  isRunFinished,
  prMergeRef,
  queueRun,
  resolveDefinition,
  summarizeRun,
  type RunFailures,
  type RunSummary,
} from '../lib/pipelines.js';
import { fetchActivePrForBranch } from '../lib/pr.js';
import { NotFoundError, UserError } from '../lib/errors.js';
import { lines, outcomeColor } from './render.js';
import type { AzBuild } from '../types/azure-devops.js';

const runRef = z.union([z.number().int().positive(), z.string().min(1)]).optional().describe('Run id or link (default: the latest run for the branch)');

function runIdOf(ref: string | number): number {
  if (typeof ref === 'number') return ref;
  const m = ref.match(/buildId=(\d+)/i) ?? ref.trim().match(/^#?(\d+)$/);
  if (!m) throw new UserError(`"${ref}" is not a pipeline run id or link.`);
  return Number(m[1]);
}

/**
 * The run that answers "what's CI saying about this branch": with an
 * active PR, its latest validation run (built from the merge, gating the
 * PR) when there is one, otherwise the branch's own latest run.
 */
async function latestRunFor(env: Env, ctx: CommandContext, branch: string, pipeline?: number): Promise<AzBuild> {
  const pr = ctx.repo ? await fetchActivePrForBranch(env.runner, { orgUrl: ctx.orgUrl, project: ctx.project, repo: ctx.repo }, branch) : null;
  const [mergeRuns, branchRuns] = await Promise.all([
    pr ? fetchRecentRuns(env.runner, ctx.orgUrl, ctx.project, prMergeRef(pr.pullRequestId), 1, { definitionId: pipeline }) : Promise.resolve([]),
    fetchRecentRuns(env.runner, ctx.orgUrl, ctx.project, branch, 1, { definitionId: pipeline }),
  ]);
  const candidates = [...mergeRuns, ...branchRuns].sort((a, b) => (b.queueTime ?? '').localeCompare(a.queueTime ?? ''));
  if (!candidates[0]) throw new NotFoundError(`No pipeline runs for branch "${branch}"${pr ? ` or its PR !${pr.pullRequestId}` : ''}.`);
  return candidates[0];
}

async function loadRun(env: Env, ctx: CommandContext, ref: string | number | undefined, branch: string | undefined, pipeline?: string): Promise<AzBuild> {
  if (ref !== undefined) return fetchRun(env.runner, ctx.orgUrl, ctx.project, runIdOf(ref));
  const definitionId = pipeline ? (await resolveDefinition(env.runner, ctx.orgUrl, ctx.project, pipeline)).id : undefined;
  return latestRunFor(env, ctx, branch ?? requireBranch(ctx, 'Finding the latest run'), definitionId);
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      resolve();
    });
  });

/** Polls until the run finishes or the timeout passes, reporting each change of state. */
async function waitForRun(env: Env, ctx: CommandContext, run: AzBuild, timeoutSeconds: number): Promise<{ run: AzBuild; timedOut: boolean }> {
  const deadline = Date.now() + timeoutSeconds * 1000;
  let last = '';
  let current = run;
  while (!isRunFinished(current)) {
    const state = `${current.definition?.name ?? 'run'} #${current.id}: ${current.status}`;
    if (state !== last) env.progress(state);
    last = state;
    if (Date.now() >= deadline || env.signal?.aborted) return { run: current, timedOut: true };
    await sleep(Math.min(10_000, Math.max(0, deadline - Date.now())), env.signal);
    current = await fetchRun(env.runner, ctx.orgUrl, ctx.project, current.id);
  }
  env.progress(`${current.definition?.name ?? 'run'} #${current.id}: ${current.result}`);
  return { run: current, timedOut: false };
}

interface WaitResult {
  run: RunSummary;
  /** True when the run was still going at the timeout — call again to keep waiting. */
  stillRunning: boolean;
  failure: RunFailures | null;
}

async function finishWait(env: Env, ctx: CommandContext, run: AzBuild, timeoutSeconds: number, logLines: number): Promise<WaitResult> {
  const waited = await waitForRun(env, ctx, run, timeoutSeconds);
  const failed = waited.run.result === 'failed' || waited.run.result === 'partiallySucceeded';
  return {
    run: summarizeRun(waited.run, ctx.orgUrl, ctx.project),
    stillRunning: waited.timedOut,
    failure: failed ? await gatherRunFailures(env.runner, ctx.orgUrl, ctx.project, waited.run, { lines: logLines }) : null,
  };
}

function renderFailure(f: RunFailures, color: ChalkInstance): string {
  if (f.failedTasks.length === 0) return color.dim(`No failed task logs in run #${f.runId} (${f.outcome}).`);
  const out: string[] = [];
  for (const t of f.failedTasks) {
    out.push(color.bold(`${t.type}: ${t.name}`));
    for (const issue of t.issues) out.push(color.red(`  ${issue}`));
    out.push(t.log);
    if (t.logTruncated) out.push(color.dim(`… last lines of ${t.logLines}; pass lines: 0 for all of it`));
    out.push('');
  }
  if (f.otherFailedTasks.length) out.push(color.yellow(`+ also failed: ${f.otherFailedTasks.join(', ')} (pass task, or all)`));
  return lines(...out);
}

function renderWait(r: WaitResult, color: ChalkInstance): string {
  return lines(
    `${color.bold(r.run.pipeline)} #${r.run.id}: ${r.stillRunning ? color.yellow(`still ${r.run.outcome}`) : outcomeColor(r.run.outcome, color)}`,
    color.dim(r.run.url),
    r.failure ? `\n${renderFailure(r.failure, color)}` : null
  );
}

/* ------------------------------------------------------------------ */

export const pipelineRuns = defineCommand({
  path: ['pipeline', 'runs'],
  summary: 'Recent pipeline runs for a branch, a PR, or one pipeline',
  args: {
    branch: z.string().optional().describe('Default: the current branch'),
    pr: z.number().int().positive().optional().describe("A PR's validation runs instead"),
    pipeline: z.string().optional().describe('Only this pipeline (name or id)'),
    top: z.number().int().min(1).max(100).default(10),
    ...contextArgs,
  },
  readOnly: true,
  async run(args, env) {
    const ctx = await resolveCtx(env, args);
    const ref = args.pr ? prMergeRef(args.pr) : (args.branch ?? requireBranch(ctx, 'pipeline runs'));
    const definitionId = args.pipeline ? (await resolveDefinition(env.runner, ctx.orgUrl, ctx.project, args.pipeline)).id : undefined;
    const runs = await fetchRecentRuns(env.runner, ctx.orgUrl, ctx.project, ref, args.top, { definitionId });
    return { ref, runs: runs.map((r) => summarizeRun(r, ctx.orgUrl, ctx.project)) };
  },
  render: (r, color) =>
    r.runs.length === 0
      ? color.dim(`No runs for ${r.ref}.`)
      : r.runs.map((run) => `${outcomeColor(run.outcome, color)}  ${run.pipeline} #${run.id}  ${color.dim(`${run.queued ?? ''}  ${run.url}`)}`).join('\n'),
});

export const pipelineLogs = defineCommand({
  path: ['pipeline', 'logs'],
  summary: 'Why a run failed: each failed task\'s errors and log tail',
  description:
    "Default run: the latest for the current branch (its PR's validation run when there is one). " +
    'Returns the failed tasks in order with their error annotations and the last lines of each log.',
  args: {
    run: runRef,
    branch: z.string().optional(),
    pipeline: z.string().optional().describe('Latest run of this pipeline (name or id)'),
    task: z.string().optional().describe('Only this failed task'),
    all: z.boolean().default(false).describe('Every failed task, not just the first two'),
    lines: z.number().int().min(0).max(20000).default(200).describe('Log lines per task; 0 for the whole log'),
    ...contextArgs,
  },
  positionals: ['run'],
  readOnly: true,
  async run(args, env) {
    const ctx = await resolveCtx(env, args);
    const run = await loadRun(env, ctx, args.run, args.branch, args.pipeline);
    const failures = await gatherRunFailures(env.runner, ctx.orgUrl, ctx.project, run, {
      lines: args.lines,
      task: args.task,
      maxTasks: args.all ? 50 : 2,
    });
    return { run: summarizeRun(run, ctx.orgUrl, ctx.project), ...failures };
  },
  render: (r, color) => lines(`${color.bold(r.run.pipeline)} #${r.run.id}: ${outcomeColor(r.run.outcome, color)}  ${color.dim(r.run.url)}`, '', renderFailure(r, color)),
});

export const pipelineRun = defineCommand({
  path: ['pipeline', 'run'],
  summary: 'Queue a pipeline by name on a branch, optionally waiting for the result',
  description:
    'pipeline is matched by exact name, then case-insensitively, then as a substring; ambiguity lists the candidates. ' +
    'With wait, returns when the run finishes (or at timeout, with stillRunning: true) — and if it failed, why.',
  args: {
    pipeline: z.string().min(1).describe('Pipeline name or id'),
    branch: z.string().optional().describe('Default: the current branch'),
    parameters: z.record(z.string(), z.string()).optional().describe('Runtime (template) parameters'),
    variables: z.record(z.string(), z.string()).optional().describe('Queue-time variables'),
    wait: z.boolean().default(false),
    timeout: z.number().int().min(10).max(3600).default(600).describe('Seconds to wait'),
    logLines: z.number().int().min(0).max(5000).default(120),
    ...contextArgs,
  },
  positionals: ['pipeline'],
  readOnly: false,
  async run(args, env) {
    const ctx = await resolveCtx(env, args);
    const branch = args.branch ?? requireBranch(ctx, 'pipeline run');
    const def = await resolveDefinition(env.runner, ctx.orgUrl, ctx.project, args.pipeline);
    const queued = await queueRun(env.runner, ctx.orgUrl, ctx.project, def.id, branch, { parameters: args.parameters, variables: args.variables });
    env.progress(`Queued ${def.name} #${queued.id} on ${branch}`);
    if (!args.wait) return { run: summarizeRun(queued, ctx.orgUrl, ctx.project), stillRunning: !isRunFinished(queued), failure: null };
    return finishWait(env, ctx, queued, args.timeout, args.logLines);
  },
  render: renderWait,
  webUrl: (r) => r.run.url,
  exitCode: (r) => (r.failure ? 4 : undefined),
});

export const pipelineWatch = defineCommand({
  path: ['pipeline', 'watch'],
  summary: 'Wait for a run to finish; if it failed, return why',
  description: 'Default run: the latest for the current branch. At timeout returns stillRunning: true — call again to keep waiting.',
  args: {
    run: runRef,
    branch: z.string().optional(),
    timeout: z.number().int().min(10).max(3600).default(600).describe('Seconds to wait'),
    logLines: z.number().int().min(0).max(5000).default(120),
    ...contextArgs,
  },
  positionals: ['run'],
  readOnly: true,
  async run(args, env) {
    const ctx = await resolveCtx(env, args);
    const run = await loadRun(env, ctx, args.run, args.branch);
    return finishWait(env, ctx, run, args.timeout, args.logLines);
  },
  render: renderWait,
  webUrl: (r) => r.run.url,
  exitCode: (r) => (r.failure ? 4 : r.stillRunning ? 5 : undefined),
});
