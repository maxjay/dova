import { z } from 'zod';
import { defineCommand, contextArgs, teamArgs, idRef, resolveCtx, workItemId } from './define.js';
import { gatherWorkItemDetails, queryWorkItems, fieldValue, SUMMARY_FIELDS, type WorkItemDetail } from '../lib/work-items.js';
import { assertHasChanges, createWorkItem, updateWorkItems } from '../lib/work-item-write.js';
import { buildWiql, isCurrentUserToken, type WiqlClause } from '../lib/wiql.js';
import { resolveIterationPath, resolveTeam } from '../lib/team-resolver.js';
import { runLink, type LinkResult } from '../lib/link.js';
import { UserError } from '../lib/errors.js';
import { indent, lines, refLine, renderTable, warningsBlock } from './render.js';
import type { ChalkInstance } from 'chalk';

const fieldsRecord = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]));

/* ------------------------------------------------------------------ *
 * wi get
 * ------------------------------------------------------------------ */

function renderDetail(d: WorkItemDetail, color: ChalkInstance): string {
  const out: string[] = [
    `${color.bold(`#${d.id}`)} ${d.title ?? ''}`,
    color.dim(`${d.type} · ${d.state} · ${d.assignedTo ? `assigned to ${d.assignedTo}` : 'unassigned'}${d.priority ? ` · P${d.priority}` : ''}`),
    '',
    `Area:      ${d.areaPath ?? '-'}`,
    `Iteration: ${d.iterationPath ?? '-'}`,
  ];
  if (d.tags.length) out.push(`Tags:      ${d.tags.join(', ')}`);
  if (d.parent) out.push(`Parent:    ${refLine(d.parent, color)}`);
  if (d.pullRequests.length) out.push(`PRs:       ${d.pullRequests.map((id) => `!${id}`).join(', ')}`);
  if (d.branches.length) out.push(`Branches:  ${d.branches.join(', ')}`);
  out.push(color.dim(d.url));
  for (const section of d.body) out.push('', color.bold(section.label), section.text);
  if (d.children.length) out.push('', color.bold(`Children (${d.children.length})`), ...d.children.map((c) => `  ${refLine(c, color)}`));
  if (d.related.length) out.push('', color.bold('Related'), ...d.related.map((c) => `  ${refLine(c, color)}`));
  if (d.comments.length) {
    const older = d.commentCount - d.comments.length;
    out.push('', color.bold(`Discussion${older > 0 ? color.dim(` (latest ${d.comments.length} of ${d.commentCount})`) : ''}`));
    for (const c of d.comments) out.push(color.dim(`${c.author ?? '?'} · ${c.date ?? ''}`), indent(c.text));
  }
  return out.join('\n');
}

export const wiGet = defineCommand({
  path: ['wi', 'get'],
  summary: 'Read work items in full: body, parent, children, linked PRs and branches, recent discussion',
  description:
    'Everything about one or more tickets in one call — description / acceptance criteria / repro steps (whichever the type uses), ' +
    'state, assignee, area, iteration, tags, parent, children, related items, linked PRs and branches, and the latest discussion comments.',
  args: {
    ids: z.array(idRef).min(1).describe('Work item ids or links'),
    comments: z.number().int().min(0).max(200).default(5).describe('How many recent discussion comments to include'),
    ...contextArgs,
  },
  positionals: ['ids'],
  readOnly: true,
  async run(args, env) {
    const ctx = await resolveCtx(env, args);
    const workItems = await gatherWorkItemDetails(env.runner, ctx.orgUrl, args.ids.map(workItemId), {
      comments: args.comments,
      fallbackProject: ctx.project,
    });
    return { workItems };
  },
  render: (r, color) => r.workItems.map((d) => renderDetail(d, color)).join(`\n\n${'─'.repeat(60)}\n\n`),
  webUrl: (r) => r.workItems[0]?.url,
});

/* ------------------------------------------------------------------ *
 * wi search
 * ------------------------------------------------------------------ */

export const wiSearch = defineCommand({
  path: ['wi', 'search'],
  summary: 'Find work items by text and filters (builds the WIQL for you)',
  description:
    'Filters combine with AND. assignedTo accepts "me". iteration accepts "current" for the team\'s current sprint. ' +
    'Pass wiql to run a raw WIQL query instead. Results are summaries — use wi_get for full bodies.',
  args: {
    text: z.string().optional().describe('Words that must appear in the title'),
    state: z.array(z.string()).optional().describe('States to include'),
    type: z.array(z.string()).optional().describe('Work item types to include'),
    assignedTo: z.string().optional().describe('"me", a name or an email'),
    tag: z.string().optional().describe('A tag the item must have'),
    iteration: z.string().optional().describe('Iteration path (includes children), or "current"'),
    area: z.string().optional().describe('Area path (includes children)'),
    excludeClosed: z.boolean().default(false).describe('Leave out Closed/Done/Removed items'),
    top: z.number().int().min(1).max(500).default(50),
    wiql: z.string().optional().describe('A raw WIQL query, used instead of every filter above'),
    team: z.string().optional().describe('Team whose current iteration "current" means'),
    ...contextArgs,
  },
  positionals: ['text'],
  readOnly: true,
  async run(args, env) {
    const ctx = await resolveCtx(env, args);
    let wiql = args.wiql;
    if (!wiql) {
      const where: WiqlClause[] = [{ field: 'System.TeamProject', op: '=', value: ctx.project }];
      if (args.text) where.push({ field: 'System.Title', op: 'CONTAINS', value: args.text });
      if (args.state?.length) where.push({ field: 'System.State', op: 'IN', value: args.state });
      if (args.type?.length) where.push({ field: 'System.WorkItemType', op: 'IN', value: args.type });
      if (args.tag) where.push({ field: 'System.Tags', op: 'CONTAINS', value: args.tag });
      if (args.area) where.push({ field: 'System.AreaPath', op: 'UNDER', value: args.area });
      if (args.excludeClosed) where.push({ field: 'System.State', op: 'NOT IN', value: ['Closed', 'Done', 'Removed', 'Resolved', 'Completed'] });
      if (args.assignedTo) {
        where.push(
          isCurrentUserToken(args.assignedTo)
            ? { field: 'System.AssignedTo', op: '=', macro: '@Me' }
            : { field: 'System.AssignedTo', op: '=', value: args.assignedTo }
        );
      }
      if (args.iteration) {
        let path = args.iteration;
        if (/^@?current$/i.test(path)) {
          const team = await resolveTeam(env.runner, ctx.orgUrl, ctx.project, { team: args.team }, { cwd: ctx.cwd });
          path = (await resolveIterationPath(env.runner, ctx.orgUrl, ctx.project, team.team)).iterationPath;
        }
        where.push({ field: 'System.IterationPath', op: 'UNDER', value: path });
      }
      wiql = buildWiql({ where, orderBy: '[System.ChangedDate] DESC' });
    }
    const items = await queryWorkItems(env.runner, ctx.orgUrl, ctx.project, wiql, {
      top: args.top,
      fields: [...SUMMARY_FIELDS, 'System.IterationPath', 'System.ChangedDate'],
    });
    return {
      count: items.length,
      items: items.map((w) => ({
        id: w.id,
        type: fieldValue(w, 'System.WorkItemType'),
        state: fieldValue(w, 'System.State'),
        title: fieldValue(w, 'System.Title'),
        assignedTo: fieldValue(w, 'System.AssignedTo'),
        iteration: fieldValue(w, 'System.IterationPath'),
        changed: fieldValue(w, 'System.ChangedDate'),
      })),
    };
  },
  render: (r, color) =>
    r.count === 0
      ? color.dim('No work items matched.')
      : renderTable(
          ['ID', 'Type', 'State', 'Title', 'Assigned To'],
          r.items.map((i) => [`#${i.id}`, i.type ?? '?', i.state ?? '?', i.title ?? '', i.assignedTo ?? color.dim('unassigned')])
        ),
});

/* ------------------------------------------------------------------ *
 * wi create (and `dova bug`, its CLI shorthand)
 * ------------------------------------------------------------------ */

const createArgs = {
  title: z.string().min(1).describe('Title'),
  type: z.string().default('Task').describe('Work item type as this project defines it: Bug, Task, User Story, Product Backlog Item, Issue, ...'),
  description: z.string().optional().describe('Body text, plain or HTML. Bugs get it as Repro Steps when the type has that field.'),
  at: z.string().optional().describe('"path/to/file.ts:42" — adds a link to that line at the current commit'),
  assignedTo: z.string().optional().describe('"me", a name or an email'),
  parent: idRef.optional().describe('Parent work item id'),
  tags: z.array(z.string()).optional(),
  priority: z.number().int().min(1).max(4).optional(),
  fields: fieldsRecord.optional().describe('Any other fields, by reference name: {"Microsoft.VSTS.Scheduling.StoryPoints": 3}'),
  link: z.boolean().default(false).describe('Also link it to the current branch (as dova link does)'),
  ...teamArgs,
  like: idRef.optional().describe('Copy area and iteration from this work item instead of resolving a team'),
  save: z.boolean().default(false).describe("With like: remember that area/iteration as this repo's default"),
  ...contextArgs,
};

type CreateResult = Awaited<ReturnType<typeof createWorkItem>> & { linked?: LinkResult };

function renderCreated(r: CreateResult, color: ChalkInstance): string {
  return lines(
    `${color.green('Created')} ${r.type} ${color.bold(`#${r.id}`)} ${r.title ?? ''}`,
    `  ${color.dim(r.url)}`,
    `  Area: ${r.areaPath}`,
    `  Iteration: ${r.iterationPath}`,
    r.parent ? `  Parent: #${r.parent}` : null,
    r.linked ? `  Linked to branch ${r.linked.branch}` : null,
    warningsBlock(r.warnings, color)
  );
}

async function runCreate(args: z.output<z.ZodObject<typeof createArgs>>, env: Parameters<typeof wiGet.run>[1]): Promise<CreateResult> {
  const ctx = await resolveCtx(env, args);
  const created = await createWorkItem(env.runner, ctx, {
    type: args.type,
    title: args.title,
    description: args.description,
    at: args.at,
    assignedTo: args.assignedTo,
    parent: args.parent !== undefined ? workItemId(args.parent) : undefined,
    tags: args.tags,
    priority: args.priority,
    fields: args.fields,
    team: args.team,
    area: args.area,
    iteration: args.iteration,
    like: args.like !== undefined ? workItemId(args.like) : undefined,
    save: args.save,
    cwd: ctx.cwd,
  });
  if (!args.link) return created;
  const linked = await runLink(env.runner, { ids: [created.id], orgUrl: ctx.orgUrl, project: ctx.project, cwd: ctx.cwd });
  return { ...created, linked };
}

export const wiCreate = defineCommand({
  path: ['wi', 'create'],
  summary: 'Create a work item, with area/iteration resolved from the team',
  description:
    "Area and iteration come from this repo's saved team defaults (or the project's only team) unless given. " +
    'Returns the new item. Set link to also link it to the current branch.',
  args: createArgs,
  positionals: ['title'],
  readOnly: false,
  run: runCreate,
  render: renderCreated,
  webUrl: (r) => r.url,
});

export const bug = defineCommand({
  path: ['bug'],
  summary: 'File a Bug (shorthand for wi create --type Bug)',
  args: { ...createArgs, type: z.string().default('Bug').describe('Work item type') },
  positionals: ['title'],
  readOnly: false,
  mcp: false,
  run: runCreate,
  render: renderCreated,
  webUrl: (r) => r.url,
});

/* ------------------------------------------------------------------ *
 * wi update
 * ------------------------------------------------------------------ */

export const wiUpdate = defineCommand({
  path: ['wi', 'update'],
  summary: 'Change any number of work items at once: state, assignee, comment, tags, iteration, fields',
  description:
    'The same changes go to every id. state takes the real state name or a category word ("done", "active", "new", "removed") ' +
    'and is checked against each item\'s type — an invalid one fails that item with the list of valid states. ' +
    'assignedTo takes "me", a name, an email, or "none". iteration takes a path, "current" or "next". comment is added to the Discussion. ' +
    'Each item reports ok/error separately; one failure does not undo the others.',
  args: {
    ids: z.array(idRef).min(1).describe('Work item ids or links'),
    state: z.string().optional(),
    assignedTo: z.string().optional(),
    title: z.string().optional(),
    description: z.string().optional().describe('Replaces the description'),
    comment: z.string().optional().describe('Added to the Discussion'),
    addTags: z.array(z.string()).optional(),
    removeTags: z.array(z.string()).optional(),
    iteration: z.string().optional(),
    area: z.string().optional(),
    priority: z.number().int().min(1).max(4).optional(),
    parent: z.number().int().min(0).optional().describe('New parent id; 0 removes the parent'),
    fields: fieldsRecord.optional().describe('Any other fields, by reference name'),
    team: z.string().optional().describe('Team for "current"/"next" iteration'),
    ...contextArgs,
  },
  positionals: ['ids'],
  readOnly: false,
  async run(args, env) {
    const { ids, team, cwd: _cwd, org: _org, project: _project, repo: _repo, ...changes } = args;
    assertHasChanges(changes);
    const ctx = await resolveCtx(env, args);
    const updated = await updateWorkItems(env.runner, ctx, ids.map(workItemId), changes, { team, cwd: ctx.cwd });
    if (updated.every((u) => !u.ok)) {
      throw new UserError(updated.length === 1 ? `#${updated[0]!.id}: ${updated[0]!.error}` : 'Every update failed.', updated.length === 1 ? [] : updated.map((u) => `#${u.id}: ${u.error}`));
    }
    return { updated };
  },
  render: (r, color) =>
    r.updated
      .map((u) =>
        u.ok
          ? `${color.green('✓')} ${refLine(u, color)}${Object.keys(u.changed).length ? color.dim(`  (${Object.keys(u.changed).map((k) => k.replace(/^.*\./, '')).join(', ')})`) : ''}`
          : `${color.red('✗')} #${u.id} ${u.error}`
      )
      .join('\n'),
  exitCode: (r) => (r.updated.some((u) => !u.ok) ? 4 : undefined),
});
