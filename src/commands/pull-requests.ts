import { z } from 'zod';
import type { ChalkInstance } from 'chalk';
import { defineCommand, contextArgs, idRef, prRef, resolveCtx, requireRepo, requireBranch, workItemId, type Env, type ContextArgs, type CommandContext } from './define.js';
import { tryGit } from '../lib/exec.js';
import { resolveDefaultBranch } from '../lib/context.js';
import { currentUser, resolveIdentity } from '../lib/identity.js';
import { readLinkedIds } from '../lib/link.js';
import { fetchWorkItemsByIds, toRef, workItemBody } from '../lib/work-items.js';
import { fetchRecentRuns, gatherRunFailures, summarizeRun, type RunFailures, type RunSummary } from '../lib/pipelines.js';
import {
  VOTES,
  createPr,
  createThread,
  fetchActivePrForBranch,
  fetchPrById,
  fetchThread,
  gatherPrDetail,
  linkWorkItemToPr,
  listPullRequests,
  patchPr,
  putReviewer,
  removeReviewer,
  replyToThread,
  repoOf,
  resolveThreadStatusInput,
  setThreadStatus,
  summarizePr,
  toThreadView,
  voteLabel,
  type PrDetail,
  type PrTicket,
  type RepoRef,
  type ThreadView,
} from '../lib/pr.js';
import { ExternalCommandError, NotFoundError, UserError } from '../lib/errors.js';
import type { AzPullRequest } from '../types/azure-devops.js';
import { indent, lines, outcomeColor, refLine, warningsBlock } from './render.js';

const mergeStrategy = z.enum(['squash', 'noFastForward', 'rebase', 'rebaseMerge']);
const prArg = idRef.optional().describe("PR id or link (default: the current branch's active PR)");

/** The PR an argument names, or the current branch's — with where it lives. */
async function loadPr(env: Env, args: ContextArgs & { pr?: string | number }): Promise<{ pr: AzPullRequest; r: RepoRef; ctx: CommandContext }> {
  const ref = prRef(args.pr);
  const ctx = await resolveCtx(env, args, ref?.fromUrl ?? {});
  if (ref) {
    const pr = await fetchPrById(env.runner, ctx.orgUrl, ref.id);
    return { pr, r: repoOf(pr, ctx.orgUrl, ctx), ctx };
  }
  const repo = requireRepo(ctx, 'Finding the current PR');
  const branch = requireBranch(ctx, 'Finding the current PR');
  const r = { orgUrl: ctx.orgUrl, project: ctx.project, repo };
  const pr = await fetchActivePrForBranch(env.runner, r, branch);
  if (!pr) throw new NotFoundError(`No active PR for branch "${branch}".`, ['Pass a PR id, or create one with pr_create.']);
  return { pr, r, ctx };
}

/* ------------------------------------------------------------------ *
 * pr get — and `dova status`, the same thing for the current branch.
 * ------------------------------------------------------------------ */

interface BranchOnlyStatus {
  kind: 'branch';
  branch: string;
  pr: null;
  workItems: PrTicket[];
  runs: RunSummary[];
  failure: RunFailures | null;
}

type PrGetResult = ({ kind: 'pr' } & PrDetail) | BranchOnlyStatus;

/** No PR yet: what the branch does have — its linked tickets and its CI. */
async function branchStatus(env: Env, ctx: CommandContext, branch: string, logLines: number): Promise<BranchOnlyStatus> {
  const [linked, runs] = await Promise.all([readLinkedIds(env.runner, branch, ctx.cwd), fetchRecentRuns(env.runner, ctx.orgUrl, ctx.project, branch, 3)]);
  const [items, failure] = await Promise.all([
    fetchWorkItemsByIds(env.runner, ctx.orgUrl, linked.ids, { relations: true }),
    runs[0]?.result === 'failed' ? gatherRunFailures(env.runner, ctx.orgUrl, ctx.project, runs[0], { lines: logLines }) : Promise.resolve(null),
  ]);
  return {
    kind: 'branch',
    branch,
    pr: null,
    workItems: items.map((i) => ({ ...toRef(i), body: workItemBody(i) })),
    runs: runs.map((run) => summarizeRun(run, ctx.orgUrl, ctx.project)),
    failure,
  };
}

function renderThread(t: ThreadView, color: ChalkInstance): string {
  const head = [color.bold(`#${t.id}`), t.unresolved ? color.yellow(t.status) : color.dim(t.status), t.location ? `${t.location.file}:${t.location.line}` : color.dim('(general)')].join('  ');
  return lines(head, ...t.comments.map((c) => `${color.dim(`  ${c.author ?? '?'}:`)}\n${indent(c.text, '    ')}`));
}

function renderFailure(f: RunFailures, color: ChalkInstance): string[] {
  const out = ['', color.bold(`Why run #${f.runId} ${f.outcome}`)];
  for (const t of f.failedTasks) {
    out.push(color.red(`✗ ${t.name}`));
    for (const issue of t.issues) out.push(color.red(`  ${issue}`));
    out.push(indent(t.log, '  │ '));
    if (t.logTruncated) out.push(color.dim(`  … last lines of ${t.logLines}; pipeline logs shows more`));
  }
  if (f.otherFailedTasks.length) out.push(color.yellow(`+ also failed: ${f.otherFailedTasks.join(', ')}`));
  return out;
}

function renderPrGet(r: PrGetResult, color: ChalkInstance): string {
  const out: string[] = [];
  if (r.kind === 'branch') {
    out.push(color.bold(`Branch: ${r.branch}`), color.dim('No active pull request.'));
  } else {
    out.push(
      `${color.bold(`!${r.id}`)} ${r.title}${r.isDraft ? color.dim(' [draft]') : ''}`,
      color.dim(`${r.status} · ${r.author} · ${r.sourceBranch} → ${r.targetBranch}${r.autoComplete ? ' · auto-complete on' : ''}`),
      color.dim(r.url)
    );
    if (r.mergeStatus && r.mergeStatus !== 'succeeded') out.push(`Merge: ${outcomeColor(r.mergeStatus, color)}`);
    if (r.description.trim()) out.push('', r.description.trim());
    if (r.reviewers.length) out.push('', color.bold('Reviewers'), ...r.reviewers.map((rv) => `  ${rv.name}${rv.required ? color.dim(' (required)') : ''}: ${outcomeColor(rv.vote, color)}`));
    if (r.policies.length) out.push('', color.bold('Policies'), ...r.policies.map((p) => `  ${outcomeColor(p.status, color)}  ${p.name}${p.blocking ? '' : color.dim(' (optional)')}`));
  }
  out.push('', color.bold('Work Items'));
  if (r.workItems.length === 0) out.push(color.dim(r.kind === 'branch' ? '  (none linked — dova link <id>)' : '  (none)'));
  for (const w of r.workItems) {
    out.push(`  ${refLine(w, color)}`);
    for (const b of w.body) out.push(color.dim(`    ${b.label}:`), indent(b.text.length > 400 ? `${b.text.slice(0, 400)}…` : b.text, '    '));
  }
  out.push('', color.bold('Pipeline Runs'));
  if (r.runs.length === 0) out.push(color.dim('  (none)'));
  for (const run of r.runs) out.push(`  ${outcomeColor(run.outcome, color)}  ${run.pipeline} #${run.id}  ${color.dim(run.url)}`);
  if (r.failure) out.push(...renderFailure(r.failure, color));
  if (r.kind === 'pr') {
    out.push('', color.bold(`Open Threads (${r.openThreads.length})`));
    if (r.openThreads.length === 0) out.push(color.dim('  (none)'));
    for (const t of r.openThreads) out.push(renderThread(t, color), '');
    if (r.resolvedThreads.length) out.push(color.dim(`${r.resolvedThreads.length} resolved thread(s) not shown.`));
  }
  return out.join('\n');
}

const prGetArgs = {
  pr: prArg,
  logLines: z.number().int().min(0).max(2000).default(80).describe('Lines of the failing task log to include when the latest run failed'),
  tickets: z.boolean().default(true).describe("Include linked work items' bodies"),
  ...contextArgs,
};

async function runPrGet(args: z.output<z.ZodObject<typeof prGetArgs>>, env: Env): Promise<PrGetResult> {
  if (args.pr === undefined) {
    const ctx = await resolveCtx(env, args);
    const repo = requireRepo(ctx, 'pr get');
    const branch = requireBranch(ctx, 'pr get');
    const r = { orgUrl: ctx.orgUrl, project: ctx.project, repo };
    const pr = await fetchActivePrForBranch(env.runner, r, branch);
    if (!pr) return branchStatus(env, ctx, branch, args.logLines);
    return { kind: 'pr', ...(await gatherPrDetail(env.runner, ctx.orgUrl, pr, r, { logLines: args.logLines, tickets: args.tickets })) };
  }
  const { pr, r, ctx } = await loadPr(env, args);
  return { kind: 'pr', ...(await gatherPrDetail(env.runner, ctx.orgUrl, pr, r, { logLines: args.logLines, tickets: args.tickets })) };
}

const prGetDescription =
  'One call for the whole state of a PR: description, reviewers and votes, branch policies, merge conflicts, linked work items with their bodies, ' +
  'every open review thread with all its comments, recent pipeline runs — and when the latest run failed, the failing task\'s error and log tail. ' +
  'With no pr, uses the current branch; if that branch has no PR yet, returns its linked work items and CI instead.';

export const prGet = defineCommand({
  path: ['pr', 'get'],
  summary: 'Everything about a PR: reviews, policies, tickets, full threads, CI and why it failed',
  description: prGetDescription,
  args: prGetArgs,
  positionals: ['pr'],
  readOnly: true,
  run: runPrGet,
  render: renderPrGet,
  webUrl: (r) => (r.kind === 'pr' ? r.url : undefined),
});

export const status = defineCommand({
  path: ['status'],
  summary: "The current branch's PR, tickets, CI and review threads (same as pr get with no id)",
  args: prGetArgs,
  readOnly: true,
  mcp: false,
  run: runPrGet,
  render: renderPrGet,
  webUrl: (r) => (r.kind === 'pr' ? r.url : undefined),
});

/* ------------------------------------------------------------------ *
 * pr list
 * ------------------------------------------------------------------ */

export const prList = defineCommand({
  path: ['pr', 'list'],
  summary: 'List PRs: by author, by reviewer ("waiting on me"), in this repo or the whole project',
  description: 'author and reviewer accept "me", a name or an email. With reviewer, each PR includes that reviewer\'s current vote.',
  args: {
    status: z.enum(['active', 'completed', 'abandoned', 'all']).default('active'),
    author: z.string().optional(),
    reviewer: z.string().optional(),
    target: z.string().optional().describe('Target branch'),
    allRepos: z.boolean().default(false).describe('Every repo in the project, not just this one'),
    top: z.number().int().min(1).max(500).default(30),
    ...contextArgs,
  },
  readOnly: true,
  async run(args, env) {
    const ctx = await resolveCtx(env, args);
    const repo = args.allRepos ? undefined : requireRepo(ctx, 'pr list (or pass allRepos)');
    const [author, reviewer] = await Promise.all([
      args.author ? resolveIdentity(env.runner, ctx.orgUrl, args.author) : Promise.resolve(null),
      args.reviewer ? resolveIdentity(env.runner, ctx.orgUrl, args.reviewer) : Promise.resolve(null),
    ]);
    const prs = await listPullRequests(env.runner, ctx.orgUrl, ctx.project, repo, {
      status: args.status,
      creatorId: author?.id,
      reviewerId: reviewer?.id,
      targetRef: args.target ? `refs/heads/${args.target.replace(/^refs\/heads\//, '')}` : undefined,
      top: args.top,
    });
    return {
      count: prs.length,
      pullRequests: prs.map((pr) => ({
        ...summarizePr(pr, repoOf(pr, ctx.orgUrl, ctx)),
        ...(reviewer ? { reviewerVote: voteLabel(pr.reviewers?.find((rv) => rv.id === reviewer.id)?.vote ?? 0) } : {}),
      })),
    };
  },
  render: (r, color) =>
    r.count === 0
      ? color.dim('No pull requests matched.')
      : r.pullRequests
          .map((p) =>
            lines(
              `${color.bold(`!${p.id}`)} ${p.title}${p.isDraft ? color.dim(' [draft]') : ''}`,
              color.dim(`  ${p.repo} · ${p.author} · ${p.sourceBranch} → ${p.targetBranch}${'reviewerVote' in p ? ` · ${String(p.reviewerVote)}` : ''}`)
            )
          )
          .join('\n'),
});

/* ------------------------------------------------------------------ *
 * pr create
 * ------------------------------------------------------------------ */

/** `#123` references in this branch's recent commit subjects. */
async function workItemsFromCommits(env: Env, cwd: string, base: string | undefined): Promise<number[]> {
  const range = base ? [`origin/${base}..HEAD`] : ['-30'];
  const log = await tryGit(env.runner, ['log', ...range, '--format=%s'], { cwd });
  const ids = new Set<number>();
  for (const m of (log ?? '').matchAll(/#(\d+)/g)) ids.add(Number(m[1]));
  return [...ids];
}

async function resolveReviewers(env: Env, orgUrl: string, optional: string[] = [], required: string[] = []) {
  const all = await Promise.all([
    ...optional.map((q) => resolveIdentity(env.runner, orgUrl, q).then((i) => ({ ...i, isRequired: false }))),
    ...required.map((q) => resolveIdentity(env.runner, orgUrl, q).then((i) => ({ ...i, isRequired: true }))),
  ]);
  return all;
}

export const prCreate = defineCommand({
  path: ['pr', 'create'],
  summary: 'Open a PR from the current branch — tickets, reviewers and auto-complete in the same call',
  description:
    'Source is the current branch, which must already be pushed. Target defaults to the repo\'s default branch. ' +
    'Work items default to the ones linked with branch_link, else #ids in commit messages. ' +
    'Reviewers take names or emails. autoComplete completes the PR when policies pass, with mergeStrategy and deleteSourceBranch.',
  args: {
    title: z.string().optional().describe('Default: the last commit subject'),
    description: z.string().optional(),
    target: z.string().optional().describe("Branch to merge into (default: the repo's default branch)"),
    draft: z.boolean().default(false),
    workItems: z.array(idRef).optional().describe('Work items to attach (default: linked to the branch)'),
    reviewers: z.array(z.string()).optional(),
    requiredReviewers: z.array(z.string()).optional(),
    autoComplete: z.boolean().default(false),
    mergeStrategy: mergeStrategy.optional(),
    deleteSourceBranch: z.boolean().default(true).describe('With autoComplete: delete the branch after merging'),
    transitionWorkItems: z.boolean().default(true).describe('Move linked work items to their done state on completion'),
    ...contextArgs,
  },
  readOnly: false,
  async run(args, env) {
    const ctx = await resolveCtx(env, args);
    const repo = requireRepo(ctx, 'pr create');
    const branch = requireBranch(ctx, 'pr create');
    const r = { orgUrl: ctx.orgUrl, project: ctx.project, repo };
    const warnings: string[] = [];

    // ADO can only open a PR from a branch it has. Checked locally, for free.
    if (!(await tryGit(env.runner, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`], { cwd: ctx.cwd }))) {
      throw new UserError(`Branch "${branch}" isn't pushed.`, [`Run: git push -u origin ${branch}`]);
    }
    const ahead = await tryGit(env.runner, ['rev-list', '--count', `origin/${branch}..${branch}`], { cwd: ctx.cwd });
    if (ahead && Number(ahead) > 0) warnings.push(`${ahead} local commit(s) on ${branch} aren't pushed and won't be in the PR.`);

    const target = args.target ?? (await resolveDefaultBranch(env.runner, ctx, ctx.cwd))?.branch;
    if (!target) throw new UserError('Could not work out the target branch.', ['Pass target.']);

    let ids = args.workItems?.map(workItemId);
    if (!ids) {
      const linked = await readLinkedIds(env.runner, branch, ctx.cwd);
      ids = linked.ids.length > 0 ? linked.ids : await workItemsFromCommits(env, ctx.cwd, target);
      if (ids.length === 0) warnings.push('No work items attached — none are linked to this branch (dova link <id>).');
    }

    const [title, reviewers, me] = await Promise.all([
      args.title ?? tryGit(env.runner, ['log', '-1', '--format=%s'], { cwd: ctx.cwd }).then((s) => s ?? `Merge ${branch}`),
      resolveReviewers(env, ctx.orgUrl, args.reviewers, args.requiredReviewers),
      args.autoComplete ? currentUser(env.runner, ctx.orgUrl) : Promise.resolve(null),
    ]);

    const completionOptions = {
      transitionWorkItems: args.transitionWorkItems,
      deleteSourceBranch: args.deleteSourceBranch,
      ...(args.mergeStrategy ? { mergeStrategy: args.mergeStrategy } : {}),
    };

    let pr: AzPullRequest;
    try {
      pr = await createPr(env.runner, r, {
        sourceRefName: `refs/heads/${branch}`,
        targetRefName: `refs/heads/${target.replace(/^refs\/heads\//, '')}`,
        title,
        description: args.description,
        isDraft: args.draft,
        workItemRefs: ids.map((id) => ({ id: String(id) })),
        reviewers: reviewers.map((rv) => ({ id: rv.id, isRequired: rv.isRequired })),
        completionOptions,
      });
    } catch (err) {
      if (err instanceof ExternalCommandError && /TF401179/.test(err.message)) {
        const existing = await fetchActivePrForBranch(env.runner, r, branch);
        throw new UserError(`An active PR already exists for ${branch} → ${target}${existing ? `: !${existing.pullRequestId}` : ''}.`, [
          'Use pr_update to change it.',
        ]);
      }
      throw err;
    }
    if (me) pr = await patchPr(env.runner, r, pr.pullRequestId, { autoCompleteSetBy: { id: me.id }, completionOptions });

    return { ...summarizePr(pr, r), workItems: ids, warnings };
  },
  render: (r, color) =>
    lines(
      `${color.green('Created')} PR ${color.bold(`!${r.id}`)}${r.isDraft ? color.dim(' [draft]') : ''} — ${r.title}`,
      `  ${color.dim(r.url)}`,
      `  ${r.sourceBranch} → ${r.targetBranch}`,
      r.workItems.length ? `  Work items: ${r.workItems.map((id) => `#${id}`).join(', ')}` : null,
      r.reviewers.length ? `  Reviewers: ${r.reviewers.map((rv) => rv.name).join(', ')}` : null,
      r.autoComplete ? '  Auto-complete: on' : null,
      warningsBlock(r.warnings, color)
    ),
  webUrl: (r) => r.url,
});

/* ------------------------------------------------------------------ *
 * pr update
 * ------------------------------------------------------------------ */

export const prUpdate = defineCommand({
  path: ['pr', 'update'],
  summary: 'Change a PR: title, description, publish/draft, reviewers, your vote, auto-complete, complete/abandon',
  description:
    'Everything given is applied in one call; the result is the PR afterwards. vote is yours: approve, approve-with-suggestions, wait, reject, reset. ' +
    'draft:false publishes a draft. status "completed" merges now (policies permitting), "abandoned" abandons, "active" reactivates. ' +
    'autoComplete:false cancels auto-complete.',
  args: {
    pr: prArg,
    title: z.string().optional(),
    description: z.string().optional(),
    draft: z.boolean().optional(),
    target: z.string().optional().describe('Retarget to this branch'),
    addReviewers: z.array(z.string()).optional(),
    addRequiredReviewers: z.array(z.string()).optional(),
    removeReviewers: z.array(z.string()).optional(),
    vote: z.enum(Object.keys(VOTES) as [keyof typeof VOTES, ...Array<keyof typeof VOTES>]).optional(),
    autoComplete: z.boolean().optional(),
    mergeStrategy: mergeStrategy.optional(),
    deleteSourceBranch: z.boolean().optional(),
    transitionWorkItems: z.boolean().optional(),
    status: z.enum(['active', 'abandoned', 'completed']).optional(),
    addWorkItems: z.array(idRef).optional(),
    ...contextArgs,
  },
  positionals: ['pr'],
  readOnly: false,
  async run(args, env) {
    const { pr, r, ctx } = await loadPr(env, args);
    const id = pr.pullRequestId;
    const done: string[] = [];

    const completionOptions = {
      ...pr.completionOptions,
      ...(args.mergeStrategy ? { mergeStrategy: args.mergeStrategy } : {}),
      ...(args.deleteSourceBranch !== undefined ? { deleteSourceBranch: args.deleteSourceBranch } : {}),
      ...(args.transitionWorkItems !== undefined ? { transitionWorkItems: args.transitionWorkItems } : {}),
    };
    const touchesCompletion = args.mergeStrategy !== undefined || args.deleteSourceBranch !== undefined || args.transitionWorkItems !== undefined;

    const needsMe = args.vote !== undefined || args.autoComplete === true;
    const [me, add, remove] = await Promise.all([
      needsMe ? currentUser(env.runner, ctx.orgUrl) : Promise.resolve(null),
      resolveReviewers(env, ctx.orgUrl, args.addReviewers, args.addRequiredReviewers),
      Promise.all((args.removeReviewers ?? []).map((q) => resolveIdentity(env.runner, ctx.orgUrl, q))),
    ]);

    // Fields on the PR itself, in one PATCH.
    const patch: Record<string, unknown> = {};
    if (args.title !== undefined) patch.title = args.title;
    if (args.description !== undefined) patch.description = args.description;
    if (args.draft !== undefined) patch.isDraft = args.draft;
    if (args.target) patch.targetRefName = `refs/heads/${args.target.replace(/^refs\/heads\//, '')}`;
    if (args.autoComplete === true) patch.autoCompleteSetBy = { id: me!.id };
    if (args.autoComplete === false) patch.autoCompleteSetBy = { id: '00000000-0000-0000-0000-000000000000' };
    if (touchesCompletion || args.autoComplete === true) patch.completionOptions = completionOptions;
    if (Object.keys(patch).length > 0) {
      await patchPr(env.runner, r, id, patch);
      done.push(...Object.keys(patch).filter((k) => k !== 'completionOptions' || touchesCompletion));
    }

    await Promise.all([
      ...add.map((rv) => putReviewer(env.runner, r, id, rv.id, { isRequired: rv.isRequired }).then(() => done.push(`added reviewer ${rv.displayName}`))),
      ...remove.map((rv) => removeReviewer(env.runner, r, id, rv.id).then(() => done.push(`removed reviewer ${rv.displayName}`))),
      ...(args.vote ? [putReviewer(env.runner, r, id, me!.id, { vote: VOTES[args.vote] }).then(() => done.push(`voted ${args.vote}`))] : []),
      ...(args.addWorkItems ?? []).map((w) => linkWorkItemToPr(env.runner, ctx.orgUrl, pr, workItemId(w)).then(() => done.push(`attached #${workItemId(w)}`))),
    ]);

    // Status last: completing should see every other change first.
    if (args.status) {
      const body: Record<string, unknown> = { status: args.status };
      if (args.status === 'completed') {
        const fresh = await fetchPrById(env.runner, ctx.orgUrl, id);
        body.lastMergeSourceCommit = fresh.lastMergeSourceCommit;
        body.completionOptions = completionOptions;
      }
      await patchPr(env.runner, r, id, body);
      done.push(`status ${args.status}`);
    }

    if (done.length === 0) throw new UserError('Nothing to change.', ['Pass at least one field to update.']);
    const after = await fetchPrById(env.runner, ctx.orgUrl, id);
    return { ...summarizePr(after, r), applied: done };
  },
  render: (r, color) =>
    lines(
      `${color.green('Updated')} PR ${color.bold(`!${r.id}`)} — ${r.title}${r.isDraft ? color.dim(' [draft]') : ''}`,
      `  ${color.dim(r.url)}`,
      ...r.applied.map((a) => `  ✓ ${a}`),
      `  Status: ${r.status}${r.autoComplete ? ' · auto-complete on' : ''}`,
      r.reviewers.length ? `  Reviewers: ${r.reviewers.map((rv) => `${rv.name} (${rv.vote})`).join(', ')}` : null
    ),
  webUrl: (r) => r.url,
});

/* ------------------------------------------------------------------ *
 * pr threads — reply, resolve and comment, as many as needed at once.
 * ------------------------------------------------------------------ */

const threadStatus = z.string().describe('active, resolved, wontfix, closed, bydesign, pending');

const threadOp = z.object({
  thread: z.number().int().positive().optional().describe('Existing thread to reply in or change; omit to start a new thread'),
  text: z.string().optional().describe('Reply, or the new thread\'s comment'),
  status: threadStatus.optional(),
  file: z.string().optional().describe('New thread only: file to comment on, e.g. src/auth.ts'),
  line: z.number().int().positive().optional().describe('New thread only: line in the PR\'s version of the file'),
  endLine: z.number().int().positive().optional(),
});
type ThreadOp = z.output<typeof threadOp>;

export const prThreads = defineCommand({
  path: ['pr', 'threads'],
  summary: 'Reply to, resolve, and open review threads — any number in one call',
  description:
    'Each op either targets an existing thread (thread + text to reply, + status to resolve/reopen — both at once is fine) ' +
    'or starts a new one (text, optionally on file + line). Ops run in order; each reports its own result. ' +
    'For a single op, the top-level thread/text/status/file/line fields work instead of ops.',
  args: {
    pr: prArg,
    ops: z.array(threadOp).optional(),
    ...threadOp.shape,
    ...contextArgs,
  },
  positionals: ['pr'],
  readOnly: false,
  async run(args, env) {
    const single: ThreadOp = { thread: args.thread, text: args.text, status: args.status, file: args.file, line: args.line, endLine: args.endLine };
    const ops = args.ops ?? (single.thread || single.text || single.status ? [single] : []);
    if (ops.length === 0) throw new UserError('No thread operations given.', ['Pass ops, or thread/text/status for one.']);
    for (const [i, op] of ops.entries()) {
      if (!op.thread && !op.text) throw new UserError(`Op ${i + 1}: a new thread needs text.`);
      if (op.thread && !op.text && !op.status) throw new UserError(`Op ${i + 1}: give text to reply, status to change, or both.`);
      if (op.status) resolveThreadStatusInput(op.status);
    }

    const { pr, r } = await loadPr(env, args);
    const id = pr.pullRequestId;
    const results: Array<{ op: number; ok: boolean; thread?: number; did?: string[]; status?: string; error?: string }> = [];
    for (const [i, op] of ops.entries()) {
      try {
        const did: string[] = [];
        let threadId = op.thread;
        let status: string | undefined;
        if (!threadId) {
          const created = await createThread(env.runner, r, id, {
            text: op.text!,
            file: op.file,
            line: op.line,
            endLine: op.endLine,
            status: op.status ? resolveThreadStatusInput(op.status) : undefined,
          });
          threadId = created.id;
          status = created.status;
          did.push(op.file ? `commented on ${op.file}${op.line ? `:${op.line}` : ''}` : 'commented');
        } else {
          if (op.text) {
            const thread = await fetchThread(env.runner, r, id, threadId);
            await replyToThread(env.runner, r, id, thread, op.text);
            did.push('replied');
          }
          if (op.status) {
            const updated = await setThreadStatus(env.runner, r, id, threadId, resolveThreadStatusInput(op.status));
            status = updated.status;
            did.push(`set ${updated.status}`);
          }
        }
        results.push({ op: i + 1, ok: true, thread: threadId, did, status });
      } catch (err) {
        results.push({ op: i + 1, ok: false, thread: op.thread, error: err instanceof Error ? err.message : String(err) });
      }
    }
    if (results.every((x) => !x.ok)) throw new UserError(results.length === 1 ? results[0]!.error! : 'Every thread operation failed.', results.length === 1 ? [] : results.map((x) => `op ${x.op}: ${x.error}`));

    const after = await Promise.all(
      [...new Set(results.filter((x) => x.ok).map((x) => x.thread!))].map((t) => fetchThread(env.runner, r, id, t).then(toThreadView))
    );
    return { pr: id, results, threads: after };
  },
  render: (r, color) =>
    r.results
      .map((x) => (x.ok ? `${color.green('✓')} thread #${x.thread}: ${x.did!.join(', ')}` : `${color.red('✗')} op ${x.op}${x.thread ? ` (thread #${x.thread})` : ''}: ${x.error}`))
      .join('\n'),
  exitCode: (r) => (r.results.some((x) => !x.ok) ? 4 : undefined),
});
