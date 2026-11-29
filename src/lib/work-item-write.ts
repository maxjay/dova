import type { Runner } from './exec.js';
import { tryGit } from './exec.js';
import { adoJson, adoList, adoUrl, projectBase } from './rest.js';
import { memo, FIVE_MINUTES } from './cache.js';
import type { ResolvedContext } from './context.js';
import { resolveIdentity } from './identity.js';
import {
  resolveCreateContext,
  resolveIterationPath,
  resolveNextIterationPath,
  resolveTeam,
  type TeamResolverPrompts,
} from './team-resolver.js';
import { fetchWorkItemTypeNames, fetchWorkItemTypeStates, resolveStateName } from './work-item-types.js';
import { buildWiWebUrl, fetchWorkItemsByIds, fieldValue, findRelationIndex, tagsOf, textToHtml, toRef, type WorkItemRef } from './work-items.js';
import { NotFoundError, UserError } from './errors.js';
import type { AzWorkItem } from '../types/azure-devops.js';

type PatchOp = { op: 'add' | 'replace' | 'remove' | 'test'; path: string; value?: unknown };

function workItemUrl(orgUrl: string, id: number): string {
  return `${orgUrl}/_apis/wit/workItems/${id}`;
}

/** Reference names of every field a type has — to know whether it keeps its detail in Repro Steps or Description. */
function fetchTypeFieldNames(runner: Runner, orgUrl: string, project: string, type: string): Promise<Set<string>> {
  return memo(`typefields:${orgUrl}:${project}:${type.toLowerCase()}`, FIVE_MINUTES, async () => {
    const fields = await adoList<{ referenceName: string }>(
      runner,
      adoUrl(projectBase(orgUrl, project), `_apis/wit/workitemtypes/${encodeURIComponent(type)}/fields`)
    );
    return new Set(fields.map((f) => f.referenceName));
  });
}

/** A Bug in Agile/Scrum/CMMI shows Repro Steps, not Description — text put in Description there is invisible on the form. */
async function bodyFieldFor(runner: Runner, orgUrl: string, project: string, type: string): Promise<string> {
  const fields = await fetchTypeFieldNames(runner, orgUrl, project, type).catch(() => new Set<string>());
  return fields.has('Microsoft.VSTS.TCM.ReproSteps') ? 'Microsoft.VSTS.TCM.ReproSteps' : 'System.Description';
}

/**
 * `{orgUrl}/{project}/_git/{repo}?path=...&version=GC{sha}&line=n` — pinned to
 * a commit, so the link stays right after the branch moves on.
 */
export async function buildFoundInPermalink(runner: Runner, ctx: Pick<ResolvedContext, 'orgUrl' | 'project' | 'repo'>, at: string, cwd?: string): Promise<string> {
  if (!ctx.repo) throw new UserError('at needs a repo in context to build a permalink.');
  const sha = await tryGit(runner, ['rev-parse', 'HEAD'], { cwd });
  if (!sha) throw new UserError('at needs a commit to point to, but HEAD could not be resolved.');
  const m = at.match(/^(.*):(\d+)$/);
  const file = m ? m[1]! : at;
  const line = m ? Number(m[2]) : null;
  const url = new URL(`${ctx.orgUrl}/${encodeURIComponent(ctx.project)}/_git/${encodeURIComponent(ctx.repo)}`);
  url.searchParams.set('path', file.startsWith('/') ? file : `/${file}`);
  url.searchParams.set('version', `GC${sha}`);
  if (line !== null) {
    url.searchParams.set('line', String(line));
    url.searchParams.set('lineEnd', String(line + 1));
    url.searchParams.set('lineStartColumn', '1');
    url.searchParams.set('lineEndColumn', '1');
  }
  return url.toString();
}

function iterationKeyword(value: string | undefined): 'current' | 'next' | null {
  const v = value?.trim().toLowerCase();
  return v === 'current' || v === '@current' ? 'current' : v === 'next' ? 'next' : null;
}

/* ------------------------------------------------------------------ *
 * Create.
 * ------------------------------------------------------------------ */

export interface CreateWorkItemOptions {
  type: string;
  title: string;
  description?: string;
  /** "path/to/file.ts:42" — appends a commit-pinned "Found in" link to the description. */
  at?: string;
  assignedTo?: string;
  parent?: number;
  tags?: string[];
  priority?: number;
  fields?: Record<string, string | number | boolean>;
  team?: string;
  area?: string;
  /** A path, or "current" / "next". */
  iteration?: string;
  like?: number;
  save?: boolean;
  cwd?: string;
  prompts?: TeamResolverPrompts;
}

export interface CreatedWorkItem extends WorkItemRef {
  project: string;
  team: string | null;
  areaPath: string;
  iterationPath: string;
  parent: number | null;
  url: string;
  warnings: string[];
}

export async function createWorkItem(runner: Runner, ctx: ResolvedContext, opts: CreateWorkItemOptions): Promise<CreatedWorkItem> {
  const { orgUrl, project } = ctx;
  const keyword = iterationKeyword(opts.iteration);
  const created = await resolveCreateContext(
    runner,
    orgUrl,
    project,
    { team: opts.team, area: opts.area, iteration: keyword ? undefined : opts.iteration },
    { cwd: opts.cwd, like: opts.like !== undefined ? String(opts.like) : undefined, save: opts.save, prompts: opts.prompts }
  );
  let iterationPath = created.iterationPath;
  if (keyword === 'next') {
    const team = created.team ?? (await resolveTeam(runner, orgUrl, project, { team: opts.team }, { cwd: opts.cwd, prompts: opts.prompts })).team;
    iterationPath = await resolveNextIterationPath(runner, orgUrl, project, team);
  }

  const [assignee, bodyField, foundIn] = await Promise.all([
    opts.assignedTo ? resolveIdentity(runner, orgUrl, opts.assignedTo) : Promise.resolve(null),
    opts.description || opts.at ? bodyFieldFor(runner, orgUrl, project, opts.type) : Promise.resolve('System.Description'),
    opts.at ? buildFoundInPermalink(runner, ctx, opts.at, opts.cwd) : Promise.resolve(null),
  ]);

  const ops: PatchOp[] = [
    { op: 'add', path: '/fields/System.Title', value: opts.title },
    { op: 'add', path: '/fields/System.AreaPath', value: created.areaPath },
    { op: 'add', path: '/fields/System.IterationPath', value: iterationPath },
  ];
  const description = [opts.description ? textToHtml(opts.description) : '', foundIn ? `<p>Found in: <a href="${foundIn}">${opts.at}</a></p>` : '']
    .filter(Boolean)
    .join('');
  if (description) ops.push({ op: 'add', path: `/fields/${bodyField}`, value: description });
  if (assignee) ops.push({ op: 'add', path: '/fields/System.AssignedTo', value: assignee.uniqueName });
  if (opts.tags?.length) ops.push({ op: 'add', path: '/fields/System.Tags', value: opts.tags.join('; ') });
  if (opts.priority !== undefined) ops.push({ op: 'add', path: '/fields/Microsoft.VSTS.Common.Priority', value: opts.priority });
  for (const [field, value] of Object.entries(opts.fields ?? {})) ops.push({ op: 'add', path: `/fields/${field}`, value });
  if (opts.parent) {
    ops.push({ op: 'add', path: '/relations/-', value: { rel: 'System.LinkTypes.Hierarchy-Reverse', url: workItemUrl(orgUrl, opts.parent) } });
  }

  let item: AzWorkItem;
  try {
    item = await adoJson<AzWorkItem>(
      runner,
      'POST',
      adoUrl(projectBase(orgUrl, project), `_apis/wit/workitems/$${encodeURIComponent(opts.type)}`),
      { contentType: 'application/json-patch+json', body: ops }
    );
  } catch (err) {
    if (err instanceof NotFoundError || (err instanceof UserError && /work item type/i.test(err.message))) {
      const types = await fetchWorkItemTypeNames(runner, orgUrl, project).catch(() => []);
      throw new UserError(`"${opts.type}" is not a work item type in "${project}".`, types.length ? [`Types: ${types.join(', ')}`] : []);
    }
    throw err;
  }

  return {
    ...toRef(item),
    project,
    team: created.team,
    areaPath: created.areaPath,
    iterationPath,
    parent: opts.parent ?? null,
    url: buildWiWebUrl(orgUrl, project, item.id),
    warnings: created.warnings,
  };
}

/* ------------------------------------------------------------------ *
 * Update — the same change applied to any number of tickets.
 * ------------------------------------------------------------------ */

export interface WorkItemChanges {
  /** A state name, or a category word: "done", "active", "new", "removed". */
  state?: string;
  /** "me", a name or an email; "" or "none" unassigns. */
  assignedTo?: string;
  title?: string;
  description?: string;
  /** Added to the Discussion. */
  comment?: string;
  addTags?: string[];
  removeTags?: string[];
  /** A path, or "current" / "next". */
  iteration?: string;
  area?: string;
  priority?: number;
  /** Parent id; 0 removes the parent. */
  parent?: number;
  fields?: Record<string, string | number | boolean>;
}

export interface UpdatedWorkItem extends WorkItemRef {
  ok: boolean;
  error?: string;
  /** Field -> new value, for what actually changed. */
  changed: Record<string, unknown>;
  url: string;
}

export function assertHasChanges(c: WorkItemChanges): void {
  if (!Object.values(c).some((v) => v !== undefined && !(Array.isArray(v) && v.length === 0))) {
    throw new UserError('No changes given.', [
      'Pass at least one of: state, assignedTo, title, description, comment, addTags, removeTags, iteration, area, priority, parent, fields.',
    ]);
  }
}

export async function updateWorkItems(
  runner: Runner,
  ctx: ResolvedContext,
  ids: number[],
  changes: WorkItemChanges,
  opts: { team?: string; cwd?: string; prompts?: TeamResolverPrompts } = {}
): Promise<UpdatedWorkItem[]> {
  if (ids.length === 0) throw new UserError('No work item ids given.');
  assertHasChanges(changes);
  const { orgUrl } = ctx;

  const items = await fetchWorkItemsByIds(runner, orgUrl, ids, { relations: true });
  const missing = ids.filter((id) => !items.some((i) => i.id === id));
  if (missing.length > 0) throw new NotFoundError(`Work items not found: ${missing.map((id) => `#${id}`).join(', ')}`);

  // Everything that's the same for every item, resolved once.
  const unassign = changes.assignedTo !== undefined && ['', 'none', 'nobody', 'unassigned'].includes(changes.assignedTo.trim().toLowerCase());
  const keyword = iterationKeyword(changes.iteration);
  const [assignee, iterationPath] = await Promise.all([
    changes.assignedTo !== undefined && !unassign ? resolveIdentity(runner, orgUrl, changes.assignedTo) : Promise.resolve(null),
    (async () => {
      if (!changes.iteration) return undefined;
      if (!keyword) return changes.iteration;
      const team = (await resolveTeam(runner, orgUrl, ctx.project, { team: opts.team }, { cwd: opts.cwd, prompts: opts.prompts })).team;
      return keyword === 'next'
        ? resolveNextIterationPath(runner, orgUrl, ctx.project, team)
        : (await resolveIterationPath(runner, orgUrl, ctx.project, team)).iterationPath;
    })(),
  ]);

  return Promise.all(
    items.map(async (item): Promise<UpdatedWorkItem> => {
      const project = fieldValue(item, 'System.TeamProject') ?? ctx.project;
      const type = fieldValue(item, 'System.WorkItemType') ?? '';
      const url = buildWiWebUrl(orgUrl, project, item.id);
      try {
        const ops: PatchOp[] = [];
        const changed: Record<string, unknown> = {};
        const set = (field: string, value: unknown) => {
          ops.push({ op: 'add', path: `/fields/${field}`, value });
          changed[field] = value;
        };

        if (changes.state) {
          const states = await fetchWorkItemTypeStates(runner, orgUrl, project, type);
          set('System.State', resolveStateName(states, type, changes.state));
        }
        if (unassign) set('System.AssignedTo', '');
        else if (assignee) set('System.AssignedTo', assignee.uniqueName);
        if (changes.title !== undefined) set('System.Title', changes.title);
        if (changes.description !== undefined) set('System.Description', textToHtml(changes.description));
        if (changes.comment) set('System.History', textToHtml(changes.comment));
        if (changes.addTags?.length || changes.removeTags?.length) {
          const remove = new Set((changes.removeTags ?? []).map((t) => t.toLowerCase()));
          const tags = tagsOf(item).filter((t) => !remove.has(t.toLowerCase()));
          for (const t of changes.addTags ?? []) if (!tags.some((x) => x.toLowerCase() === t.toLowerCase())) tags.push(t);
          set('System.Tags', tags.join('; '));
        }
        if (iterationPath) set('System.IterationPath', iterationPath);
        if (changes.area) set('System.AreaPath', changes.area);
        if (changes.priority !== undefined) set('Microsoft.VSTS.Common.Priority', changes.priority);
        for (const [field, value] of Object.entries(changes.fields ?? {})) set(field, value);

        if (changes.parent !== undefined) {
          const existing = findRelationIndex(item, (r) => r.rel === 'System.LinkTypes.Hierarchy-Reverse');
          if (existing !== -1) ops.push({ op: 'remove', path: `/relations/${existing}` });
          if (changes.parent > 0) {
            ops.push({ op: 'add', path: '/relations/-', value: { rel: 'System.LinkTypes.Hierarchy-Reverse', url: workItemUrl(orgUrl, changes.parent) } });
          }
          changed.parent = changes.parent > 0 ? changes.parent : null;
        }

        const updated = await adoJson<AzWorkItem>(runner, 'PATCH', adoUrl(orgUrl, `_apis/wit/workitems/${item.id}`), {
          contentType: 'application/json-patch+json',
          body: ops,
        });
        if ('System.History' in changed) changed['System.History'] = changes.comment;
        if ('System.Description' in changed) changed['System.Description'] = changes.description;
        return { ...toRef(updated), ok: true, changed, url };
      } catch (err) {
        // One bad ticket doesn't undo the others — each result says how it went.
        const hints = (err as { hints?: string[] }).hints ?? [];
        const message = err instanceof Error ? err.message : String(err);
        return { ...toRef(item), ok: false, error: [message, ...hints].join(' '), changed: {}, url };
      }
    })
  );
}
