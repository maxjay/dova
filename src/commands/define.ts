import { z } from 'zod';
import type { ChalkInstance } from 'chalk';
import type { Runner } from '../lib/exec.js';
import { resolveContext, type ResolvedContext } from '../lib/context.js';
import { UserError } from '../lib/errors.js';
import { parseIdArgument, parsePrUrl, parseWorkItemUrl, looksLikeUrl } from '../lib/urls.js';

/**
 * One dova command, defined once and served twice: as `dova <path...>` on
 * the command line, and as the MCP tool `<path joined by _>`. The zod
 * shape is the single source of truth for both — commander flags and the
 * tool's JSON schema are generated from it, so the two surfaces can't
 * drift apart.
 */

export interface Env {
  runner: Runner;
  /** Where a command without an explicit `cwd` resolves its repo from. */
  cwd: string;
  /** Whether a person can be asked a question. Always false over MCP. */
  interactive: boolean;
  /** Progress for long waits (pipeline runs): a status line on the CLI, a progress notification over MCP. */
  progress(message: string): void;
  signal?: AbortSignal;
}

export type Shape = z.ZodRawShape;
export type ArgsOf<S extends Shape> = z.output<z.ZodObject<S>>;

export interface CommandDef<S extends Shape = Shape, R = unknown> {
  /** ['pr', 'get'] → `dova pr get`, tool `pr_get`. */
  path: string[];
  /** One line: CLI help, and the first line of the tool description. */
  summary: string;
  /** What it returns and when to use it — what an agent reads to choose this tool. */
  description?: string;
  args: S;
  /** Args taken positionally on the CLI, in order. An array arg is variadic and must be last. */
  positionals?: Array<keyof S & string>;
  readOnly: boolean;
  destructive?: boolean;
  /** Where this command appears. Defaults to both. */
  cli?: boolean;
  mcp?: boolean;
  run(args: ArgsOf<S>, env: Env): Promise<R>;
  /** Human output for the CLI. Without one, the CLI prints JSON. */
  render?(result: R, color: ChalkInstance): string;
  /** The page `--web` opens. */
  webUrl?(result: R): string | undefined;
  /** CLI exit code for a result that completed but isn't a success (a failed pipeline run). */
  exitCode?(result: R): number | undefined;
}

// Registry entries are heterogeneous; their own definitions stay fully typed.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyCommand = CommandDef<any, any>;

export function defineCommand<S extends Shape, R>(def: CommandDef<S, R>): CommandDef<S, R> {
  return def;
}

export function toolName(def: AnyCommand): string {
  return def.path.join('_');
}

/* ------------------------------------------------------------------ *
 * Shared argument shapes.
 * ------------------------------------------------------------------ */

export const contextArgs = {
  cwd: z.string().optional().describe('Repo directory to infer org/project/repo/branch from (default: current directory)'),
  org: z.string().optional().describe('Organization name or URL (default: from the git remote)'),
  project: z.string().optional().describe('Project (default: from the git remote)'),
  repo: z.string().optional().describe('Repository (default: from the git remote)'),
};

export type ContextArgs = { cwd?: string; org?: string; project?: string; repo?: string };

/** An id given as a number, "#123", "123", or a link to it. */
export const idRef = z.union([z.number().int().positive(), z.string().min(1)]);

export const teamArgs = {
  team: z.string().optional().describe('Team whose area/iteration to use (default: saved for this repo, or the only team)'),
  area: z.string().optional().describe('Area path, set directly'),
  iteration: z.string().optional().describe('Iteration path, or "current" / "next"'),
};

export interface CommandContext extends ResolvedContext {
  cwd: string;
}

export async function resolveCtx(env: Env, args: ContextArgs, override: { org?: string; orgUrl?: string; project?: string; repo?: string } = {}): Promise<CommandContext> {
  const cwd = args.cwd ?? env.cwd;
  const ctx = await resolveContext(
    env.runner,
    {
      org: args.org ?? override.org,
      orgUrl: args.org ? undefined : override.orgUrl,
      project: args.project ?? override.project,
      repo: args.repo ?? override.repo,
    },
    { cwd }
  );
  return { ...ctx, cwd };
}

export function requireRepo(ctx: CommandContext, what: string): string {
  if (!ctx.repo) throw new UserError(`${what} needs a repository.`, ['Run it inside a clone of an Azure Repos repo, or pass repo.']);
  return ctx.repo;
}

export function requireBranch(ctx: CommandContext, what: string): string {
  if (!ctx.branch) throw new UserError(`${what} needs a current branch (detached HEAD?).`, ['Check out a branch, or pass one explicitly.']);
  return ctx.branch;
}

/** A work item reference → its id. Accepts 123, "123", "#123", or a work item link. */
export function workItemId(ref: string | number): number {
  if (typeof ref === 'number') return ref;
  const trimmed = ref.trim().replace(/^#/, '');
  const bare = parseIdArgument(trimmed);
  if (bare !== null) return bare;
  const fromUrl = looksLikeUrl(trimmed) ? parseWorkItemUrl(trimmed) : null;
  if (fromUrl) return fromUrl.id;
  throw new UserError(`"${ref}" is not a work item id or link.`);
}

export interface PrRef {
  id: number;
  /** Present when the PR was given as a link — its org/project/repo win over the local repo's. */
  fromUrl?: { org: string; orgUrl: string; project: string; repo: string };
}

/** A PR reference → its id. Accepts 612, "612", "!612", or a PR link. undefined means "the current branch's PR". */
export function prRef(ref: string | number | undefined): PrRef | undefined {
  if (ref === undefined) return undefined;
  if (typeof ref === 'number') return { id: ref };
  const trimmed = ref.trim().replace(/^[!#]/, '');
  const bare = parseIdArgument(trimmed);
  if (bare !== null) return { id: bare };
  const url = looksLikeUrl(trimmed) ? parsePrUrl(trimmed) : null;
  if (url) return { id: url.id, fromUrl: { org: url.org, orgUrl: url.orgUrl, project: url.project, repo: url.repo } };
  throw new UserError(`"${ref}" is not a pull request id or link.`);
}
