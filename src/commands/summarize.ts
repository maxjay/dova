import { z } from 'zod';
import { defineCommand, contextArgs, prRef, resolveCtx, type CommandContext, type Env } from './define.js';
import { tryGit, resolveOrFetchBranchRef } from '../lib/exec.js';
import { resolveDefaultBranch } from '../lib/context.js';
import { fetchActivePrForBranch, fetchPrById, stripHeads } from '../lib/pr.js';
import { readLinkedIds } from '../lib/link.js';
import { fetchWorkItemsByIds, toRef, workItemBody, type WorkItemBody, type WorkItemRef } from '../lib/work-items.js';
import { UserError } from '../lib/errors.js';
import { lines, refLine } from './render.js';

export type BaseSource = 'arg' | 'pr-target' | 'origin-head' | 'repo-default';

export interface SummarizeResult {
  branch: string;
  /** The ref actually compared against, e.g. "origin/main". */
  base: string;
  baseSource: BaseSource;
  pr: { id: number; title: string; description: string } | null;
  workItems: Array<WorkItemRef & { primary: boolean; body: WorkItemBody[] }>;
  commits: Array<{ sha: string; subject: string }>;
  diffStat: string;
  /** Pathspecs the diff was limited to. */
  files?: string[];
  /** The patch — present when files were named, or full was set. */
  patch?: string;
  /** Working-tree changes, only for the checked-out branch: not in the diff above, which compares commits. */
  uncommitted?: { stat: string; untracked: string[]; patch?: string };
}

function diffArgs(range: string, files: string[] | undefined, extra: string[] = []): string[] {
  const args = ['diff', ...extra, range];
  if (files && files.length > 0) args.push('--', ...files);
  return args;
}

/** Prefers the up-to-date remote-tracking ref over a possibly-stale local one. */
export async function resolveDiffableRef(env: Env, base: string, cwd: string): Promise<string> {
  const remote = `origin/${base}`;
  if (await tryGit(env.runner, ['rev-parse', '--verify', '--quiet', remote], { cwd })) return remote;
  if (await tryGit(env.runner, ['rev-parse', '--verify', '--quiet', base], { cwd })) return base;
  throw new UserError(`Neither "${remote}" nor "${base}" resolves to a ref to compare against.`, ['Pass base explicitly, or fetch first.']);
}

export async function gatherSummary(
  env: Env,
  ctx: CommandContext,
  branch: string,
  opts: { base?: string; baseSource?: BaseSource; prId?: number; files?: string[]; full?: boolean }
): Promise<SummarizeResult> {
  const cwd = ctx.cwd;
  // Fetches the branch first if it isn't local — so this works for a PR
  // never checked out here, without touching the working tree.
  const headRef = await resolveOrFetchBranchRef(env.runner, branch, cwd);
  const r = ctx.repo ? { orgUrl: ctx.orgUrl, project: ctx.project, repo: ctx.repo } : null;

  const [linked, pr] = await Promise.all([
    readLinkedIds(env.runner, branch, cwd),
    opts.prId ? fetchPrById(env.runner, ctx.orgUrl, opts.prId) : r ? fetchActivePrForBranch(env.runner, r, branch) : Promise.resolve(null),
  ]);

  let base = opts.base;
  let baseSource: BaseSource = opts.baseSource ?? 'arg';
  if (!base && pr) {
    base = stripHeads(pr.targetRefName);
    baseSource = 'pr-target';
  }
  if (!base) {
    const fromRepo = await resolveDefaultBranch(env.runner, ctx, cwd);
    if (!fromRepo) throw new UserError(`Could not work out what to compare "${branch}" against.`, ['Pass base.']);
    base = fromRepo.branch;
    baseSource = fromRepo.source;
  }

  const items = await fetchWorkItemsByIds(env.runner, ctx.orgUrl, linked.ids, { relations: true });
  const diffable = await resolveDiffableRef(env, base, cwd);
  const range = `${diffable}...${headRef}`;
  const wantPatch = Boolean(opts.full) || (opts.files?.length ?? 0) > 0;

  const [logRaw, diffStat, patch, current] = await Promise.all([
    tryGit(env.runner, ['log', '--pretty=format:%H%x09%s', `${diffable}..${headRef}`], { cwd }),
    tryGit(env.runner, diffArgs(range, opts.files, ['--stat']), { cwd }),
    wantPatch ? tryGit(env.runner, diffArgs(range, opts.files), { cwd }) : Promise.resolve(null),
    tryGit(env.runner, ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd }),
  ]);

  const result: SummarizeResult = {
    branch,
    base: diffable,
    baseSource,
    pr: pr ? { id: pr.pullRequestId, title: pr.title, description: pr.description ?? '' } : null,
    workItems: linked.ids.map((id) => {
      const item = items.find((i) => i.id === id);
      return item
        ? { ...toRef(item), primary: id === linked.primary, body: workItemBody(item) }
        : { id, type: null, state: null, title: null, primary: id === linked.primary, body: [] };
    }),
    commits: (logRaw ?? '')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [sha, subject] = line.split('\t');
        return { sha: (sha ?? '').slice(0, 10), subject: subject ?? '' };
      }),
    diffStat: diffStat ?? '',
  };
  if (opts.files?.length) result.files = opts.files;
  if (wantPatch) result.patch = patch ?? '';

  if (current === branch) {
    const [stat, untrackedRaw, wtPatch] = await Promise.all([
      tryGit(env.runner, diffArgs('HEAD', opts.files, ['--stat']), { cwd }),
      tryGit(env.runner, ['ls-files', '--others', '--exclude-standard', ...(opts.files ?? [])], { cwd }),
      wantPatch ? tryGit(env.runner, diffArgs('HEAD', opts.files), { cwd }) : Promise.resolve(null),
    ]);
    const untracked = (untrackedRaw ?? '').split('\n').filter(Boolean);
    if (stat || untracked.length > 0) {
      result.uncommitted = { stat: stat ?? '', untracked };
      if (wtPatch) result.uncommitted.patch = wtPatch;
    }
  }
  return result;
}

export const summarize = defineCommand({
  path: ['summarize'],
  summary: 'Catch up on a branch or PR: its tickets, commits, and diff (or the patch for chosen files)',
  description:
    'For a branch name, a PR id/link, or the current branch: linked work items with their bodies, the PR\'s title and description, ' +
    'commits since it diverged, and a diff stat. Name files to get their actual patch — that is how to read code changes. ' +
    'Fetches the branch if it is not local; never checks anything out. Uncommitted work on the current branch is reported separately.',
  args: {
    target: z.string().optional().describe('Branch name, PR id, or PR link (default: current branch)'),
    base: z.string().optional().describe("Compare against this branch (default: the PR's target, else the repo default)"),
    files: z.array(z.string()).optional().describe('Paths (or directories) to return the patch for'),
    full: z.boolean().default(false).describe('Return the whole patch'),
    ...contextArgs,
  },
  positionals: ['target'],
  readOnly: true,
  async run(args, env) {
    const asPr = args.target && /^(!?\d+|https?:\/\/)/.test(args.target.trim()) ? prRef(args.target) : undefined;
    const ctx = await resolveCtx(env, args, asPr?.fromUrl ?? {});
    let branch: string;
    if (asPr) {
      const pr = await fetchPrById(env.runner, ctx.orgUrl, asPr.id);
      branch = stripHeads(pr.sourceRefName);
      return gatherSummary(env, ctx, branch, {
        base: args.base ?? stripHeads(pr.targetRefName),
        baseSource: args.base ? 'arg' : 'pr-target',
        prId: asPr.id,
        files: args.files,
        full: args.full,
      });
    }
    branch = args.target ?? ctx.branch ?? '';
    if (!branch) throw new UserError('Not on a branch (detached HEAD?).', ['Pass a branch name or PR id.']);
    return gatherSummary(env, ctx, branch, { base: args.base, files: args.files, full: args.full });
  },
  render: (r, color) => {
    const out: string[] = [color.bold(`Branch: ${r.branch}`), color.dim(`compared against ${r.base}`), ''];
    if (r.pr) out.push(color.bold(`!${r.pr.id} ${r.pr.title}`), ...(r.pr.description ? [r.pr.description, ''] : ['']));
    if (r.workItems.length === 0) out.push(color.dim('(no linked work items — dova link <id>)'), '');
    for (const w of r.workItems) {
      out.push(color.bold(refLine(w, color) + (w.primary ? color.cyan(' (primary)') : '')));
      for (const s of w.body) out.push(color.dim(`${s.label}:`), s.text);
      out.push('');
    }
    out.push(color.bold(`Commits (${r.commits.length})`));
    out.push(...(r.commits.length ? r.commits.map((c) => `  ${color.dim(c.sha.slice(0, 7))} ${c.subject}`) : [color.dim('  (none)')]));
    out.push('', color.bold('Diff') + (r.files ? color.dim(` — ${r.files.join(' ')}`) : ''));
    out.push(r.patch !== undefined ? r.patch || color.dim('  (no changes)') : r.diffStat.trim() || color.dim('  (no changes)'));
    if (r.uncommitted) {
      out.push('', color.bold('Uncommitted') + color.dim(' — not in the diff above'));
      out.push(r.uncommitted.patch ?? r.uncommitted.stat.trim());
      out.push(...r.uncommitted.untracked.map((f) => `  ${color.green('?')} ${f}`));
    }
    return lines(...out);
  },
});
