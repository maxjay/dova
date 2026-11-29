import fs from 'node:fs';
import { z } from 'zod';
import { defineCommand, contextArgs, idRef, resolveCtx, workItemId, prRef } from './define.js';
import { adoList, adoUrl, projectBase, API_VERSION } from '../lib/rest.js';
import { memo, FIVE_MINUTES } from '../lib/cache.js';
import { listPullRequests, summarizePr, repoOf, fetchPrById, gatherPrDetail } from '../lib/pr.js';
import { runLink, runUnlink, gatherLinkedBranches } from '../lib/link.js';
import { gatherWorkItemDetails } from '../lib/work-items.js';
import { NotFoundError, UserError } from '../lib/errors.js';
import { lines, refLine, renderTable, warningsBlock } from './render.js';
import type { AzGitRepository } from '../types/azure-devops.js';
import type { RestMethod } from '../lib/exec.js';

/* ------------------------------------------------------------------ *
 * repo find
 * ------------------------------------------------------------------ */

export const repoFind = defineCommand({
  path: ['repo', 'find'],
  summary: 'Find repositories by name across every project in the organization',
  description:
    'Matches exact name first, then case-insensitive, then substring; no query lists them all. Returns clone URLs and default branch. ' +
    'With prs, includes each match\'s active pull requests (for up to 5 matches).',
  args: {
    query: z.string().optional(),
    prs: z.boolean().default(false).describe('Include active PRs for each match'),
    includeDisabled: z.boolean().default(false),
    ...contextArgs,
  },
  positionals: ['query'],
  readOnly: true,
  async run(args, env) {
    const ctx = await resolveCtx(env, args);
    const all = await memo(`repos:${ctx.orgUrl}`, FIVE_MINUTES, () => adoList<AzGitRepository>(env.runner, adoUrl(ctx.orgUrl, '_apis/git/repositories')));
    const usable = all.filter((r) => args.includeDisabled || !r.isDisabled);
    let matches = usable;
    if (args.query) {
      const q = args.query.trim().toLowerCase();
      const tiers = [usable.filter((r) => r.name === args.query), usable.filter((r) => r.name.toLowerCase() === q), usable.filter((r) => r.name.toLowerCase().includes(q))];
      matches = tiers.find((t) => t.length > 0) ?? [];
      if (matches.length === 0) throw new NotFoundError(`No repository matches "${args.query}".`);
    }
    matches = [...matches].sort((a, b) => a.name.localeCompare(b.name));

    const withPrs = args.prs ? matches.slice(0, 5) : [];
    const prLists = await Promise.all(
      withPrs.map((r) => listPullRequests(env.runner, ctx.orgUrl, r.project!.name, r.name, { status: 'active', top: 20 }))
    );
    return {
      count: matches.length,
      repos: matches.map((r) => {
        const i = withPrs.indexOf(r);
        return {
          name: r.name,
          project: r.project?.name ?? null,
          defaultBranch: r.defaultBranch?.replace(/^refs\/heads\//, '') ?? null,
          cloneUrl: r.remoteUrl ?? null,
          sshUrl: r.sshUrl ?? null,
          webUrl: r.webUrl ?? null,
          sizeBytes: r.size ?? null,
          disabled: Boolean(r.isDisabled),
          ...(i >= 0 ? { pullRequests: prLists[i]!.map((pr) => summarizePr(pr, repoOf(pr, ctx.orgUrl))) } : {}),
        };
      }),
    };
  },
  render: (r, color) =>
    lines(
      renderTable(['Repo', 'Project', 'Default', 'Clone URL'], r.repos.map((x) => [x.name, x.project ?? '', x.defaultBranch ?? '', x.cloneUrl ?? ''])),
      ...r.repos
        .filter((x) => x.pullRequests)
        .map((x) => `\n${color.bold(x.name)} — ${x.pullRequests!.length} active PR(s)\n${x.pullRequests!.map((p) => `  !${p.id} ${p.title} ${color.dim(`(${p.author})`)}`).join('\n')}`)
    ),
});

/* ------------------------------------------------------------------ *
 * Branch linkage.
 * ------------------------------------------------------------------ */

export const link = defineCommand({
  path: ['link'],
  summary: 'Link the current branch to work items, so pr create attaches them',
  description:
    'Adds to whatever is already linked. The first linked id is primary unless primary is given. ' +
    'If a ticket has open children, they are listed in openChildren — link those ids instead if that is the actual work. Never touches git branches.',
  args: {
    ids: z.array(idRef).min(1),
    primary: idRef.optional(),
    ...contextArgs,
  },
  positionals: ['ids'],
  readOnly: false,
  async run(args, env) {
    const ctx = await resolveCtx(env, args);
    return runLink(env.runner, {
      ids: args.ids.map(workItemId),
      primary: args.primary !== undefined ? workItemId(args.primary) : undefined,
      orgUrl: ctx.orgUrl,
      project: ctx.project,
      cwd: ctx.cwd,
    });
  },
  render: (r, color) =>
    lines(
      `${color.bold('Branch:')} ${r.branch}`,
      '',
      color.bold('Linked work items:'),
      ...r.workItems.map((w) => `  ${refLine(w, color)}${w.primary ? color.cyan(' (primary)') : ''}`),
      ...r.openChildren.map((g) => `\n#${g.parent} has open children: ${g.children.map((c) => `#${c.id}`).join(', ')}\n${color.dim(`  dova link ${g.children.map((c) => c.id).join(' ')} — if those are the actual work`)}`),
      warningsBlock(r.warnings, color)
    ),
});

export const unlink = defineCommand({
  path: ['unlink'],
  summary: 'Remove work item links from the current branch',
  args: {
    ids: z.array(idRef).default([]),
    all: z.boolean().default(false),
    ...contextArgs,
  },
  positionals: ['ids'],
  readOnly: false,
  async run(args, env) {
    const ctx = await resolveCtx(env, args);
    return runUnlink(env.runner, { ids: args.ids.map(workItemId), all: args.all, orgUrl: ctx.orgUrl, cwd: ctx.cwd });
  },
  render: (r, color) =>
    lines(
      `${color.bold('Removed:')} ${r.removed.map((id) => `#${id}`).join(', ')} from ${r.branch}`,
      r.workItems.length ? `Still linked: ${r.workItems.map((w) => `#${w.id}`).join(', ')}` : color.dim('Nothing linked any more.'),
      warningsBlock(r.warnings, color)
    ),
});

export const branches = defineCommand({
  path: ['branches'],
  summary: 'Local branches linked to work items, most recently active first',
  args: { ...contextArgs },
  readOnly: true,
  async run(args, env) {
    const ctx = await resolveCtx(env, args);
    return { branches: await gatherLinkedBranches(env.runner, ctx.orgUrl, ctx.cwd) };
  },
  render: (r, color) =>
    r.branches.length === 0
      ? color.dim('No branches are linked to work items yet — dova link <id>.')
      : renderTable(
          ['Branch', 'Ticket', ''],
          r.branches.map((b) => [b.branch, b.primary ? refLine(b.primary, color) : '', b.otherIds.length ? color.dim(`+${b.otherIds.length} more`) : ''])
        ),
});

/* ------------------------------------------------------------------ *
 * view — a pasted link or bare id, whichever kind it is. CLI only: an
 * agent always knows whether it holds a ticket or a PR.
 * ------------------------------------------------------------------ */

export const view = defineCommand({
  path: ['view'],
  summary: 'Show a work item or PR from its id or link — detects which',
  args: { ref: z.string().min(1), ...contextArgs },
  positionals: ['ref'],
  readOnly: true,
  mcp: false,
  async run(args, env) {
    const isPrLink = /\/pullrequest\//i.test(args.ref);
    const ref = isPrLink ? prRef(args.ref) : undefined;
    const ctx = await resolveCtx(env, args, ref?.fromUrl ?? {});
    if (ref) {
      const pr = await fetchPrById(env.runner, ctx.orgUrl, ref.id);
      return { kind: 'pr' as const, pr: await gatherPrDetail(env.runner, ctx.orgUrl, pr, repoOf(pr, ctx.orgUrl, ctx)) };
    }
    const id = workItemId(args.ref);
    // Ids are separate namespaces: ask both at once, prefer the ticket.
    const [wi, pr] = await Promise.allSettled([
      gatherWorkItemDetails(env.runner, ctx.orgUrl, [id], { fallbackProject: ctx.project }),
      fetchPrById(env.runner, ctx.orgUrl, id),
    ]);
    if (wi.status === 'fulfilled') return { kind: 'workItem' as const, workItem: wi.value[0]! };
    if (pr.status === 'fulfilled') return { kind: 'pr' as const, pr: await gatherPrDetail(env.runner, ctx.orgUrl, pr.value, repoOf(pr.value, ctx.orgUrl, ctx)) };
    throw new NotFoundError(`#${id} is neither a work item nor a pull request.`);
  },
  render: (r, color) =>
    r.kind === 'workItem'
      ? `${color.bold(`#${r.workItem.id}`)} ${r.workItem.title}\n${color.dim(r.workItem.url)}\n${r.workItem.body.map((b) => `\n${color.bold(b.label)}\n${b.text}`).join('\n')}`
      : `${color.bold(`!${r.pr.id}`)} ${r.pr.title}\n${color.dim(r.pr.url)}\n\n${r.pr.description}`,
  webUrl: (r) => (r.kind === 'workItem' ? r.workItem.url : r.pr.url),
});

/* ------------------------------------------------------------------ *
 * api — the escape hatch.
 * ------------------------------------------------------------------ */

/**
 *   - absolute (http(s)://...)  -> as-is
 *   - leading "/"               -> relative to the org   (/_apis/projects)
 *   - otherwise                 -> relative to the project (_apis/wit/workitems/123)
 */
export function buildApiUrl(path: string, orgUrl: string, project?: string): string {
  let url: URL;
  if (/^https?:\/\//i.test(path)) url = new URL(path);
  else if (path.startsWith('/')) url = new URL(orgUrl + path);
  else {
    if (!project) throw new UserError('This path needs a project — pass project, or start it with "/" for an org-level path.');
    url = new URL(`${projectBase(orgUrl, project)}/${path}`);
  }
  if (!url.searchParams.has('api-version')) url.searchParams.set('api-version', API_VERSION);
  return url.toString();
}

export const api = defineCommand({
  path: ['api'],
  summary: 'Any Azure DevOps REST call, authenticated — for whatever the other commands don\'t cover',
  description:
    'path: "_apis/..." is relative to the project, "/_apis/..." to the organization, or a full URL. api-version defaults to 7.1. ' +
    'body is JSON (on the CLI, a JSON string or @file.json). Work item PATCH bodies need contentType application/json-patch+json.',
  args: {
    path: z.string().min(1),
    method: z.enum(['GET', 'POST', 'PATCH', 'PUT', 'DELETE']).default('GET'),
    body: z.unknown().optional(),
    contentType: z.string().optional(),
    ...contextArgs,
  },
  positionals: ['path'],
  readOnly: false,
  destructive: true,
  async run(args, env) {
    const ctx = await resolveCtx(env, args);
    let body = args.body;
    if (typeof body === 'string') {
      const raw = body.startsWith('@') ? fs.readFileSync(body.slice(1), 'utf8') : body;
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
    }
    const url = buildApiUrl(args.path, ctx.orgUrl, ctx.project);
    const res = await env.runner.rest({ method: args.method as RestMethod, url, body, contentType: args.contentType });
    let data: unknown = res.text;
    try {
      data = res.text ? JSON.parse(res.text) : null;
    } catch {
      // Plain text (logs) — returned as-is.
    }
    if (res.status >= 400) {
      const message = typeof data === 'object' && data && 'message' in data ? String((data as { message: unknown }).message) : res.text.slice(0, 500);
      throw new UserError(`${args.method} ${url} returned ${res.status}: ${message}`);
    }
    return { status: res.status, data };
  },
  render: (r) => (typeof r.data === 'string' ? r.data : JSON.stringify(r.data, null, 2)),
});
