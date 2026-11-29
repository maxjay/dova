import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { COMMANDS } from '../commands/index.js';
import { toolName, type AnyCommand, type Env } from '../commands/define.js';
import { defaultRunner, type Runner } from '../lib/exec.js';
import { DovaError } from '../lib/errors.js';
import { VERSION } from '../version.js';

export const SERVER_INSTRUCTIONS = `dova is Azure DevOps for agents: each tool does a whole job — every lookup, follow-up request and ID resolution behind it — and returns everything the next step needs.

Org, project, repo and branch come from the git remote of cwd (default: the server's working directory); pass cwd when working in another repo. Pass org/project/repo only to reach outside it.

Start here:
- pr_get with no pr: the current branch's PR — description, reviewers and votes, policies, linked work items with their bodies, every open thread in full, CI, and if the latest run failed, the failing task's error and log tail. Without a PR, the branch's linked work items and CI.
- wi_get: tickets in full (body, parent, children, linked PRs, discussion).
- summarize with files: the actual code changes of a branch or PR.

Rules:
- link a branch to its work items before pr_create, or the PR opens with none attached.
- dova never creates, switches or pushes branches — use git. pr_create needs the branch pushed.
- Answer review feedback with one pr_threads call: an op per thread, each with text and/or status ("resolved").
- wi_update takes many ids; state accepts the type's real state names or "done"/"active"/"new"; invalid values come back with the valid ones listed.
- People ("me", names, emails) are resolved for you everywhere.
- api is the escape hatch for anything else, already authenticated.`;

function formatError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const hints = err instanceof DovaError ? err.hints : [];
  return [message, ...hints].join('\n');
}

/** Nulls carry no information an agent can use; dropping them saves tokens on every result. */
function toText(result: unknown): string {
  return JSON.stringify(result, (_key, value) => (value === null ? undefined : value), 1);
}

export interface McpServerOptions {
  runner?: Runner;
  cwd?: string;
}

export function registerTool(server: McpServer, def: AnyCommand, opts: Required<McpServerOptions>): void {
  server.registerTool(
    toolName(def),
    {
      title: def.summary,
      description: def.description ? `${def.summary}.\n\n${def.description}` : def.summary,
      inputSchema: def.args,
      annotations: {
        readOnlyHint: def.readOnly,
        destructiveHint: def.destructive ?? false,
        openWorldHint: true,
      },
    },
    // The SDK infers argument types from the shape; the command validates its own.
    (async (args: Record<string, unknown>, extra: { signal: AbortSignal; _meta?: { progressToken?: string | number }; sendNotification: (n: never) => Promise<void> }): Promise<CallToolResult> => {
      const progressToken = extra._meta?.progressToken;
      let step = 0;
      const env: Env = {
        runner: opts.runner,
        cwd: opts.cwd,
        interactive: false,
        signal: extra.signal,
        progress: (message) => {
          if (progressToken === undefined) return;
          void extra
            .sendNotification({ method: 'notifications/progress', params: { progressToken, progress: ++step, message } } as never)
            .catch(() => {});
        },
      };
      try {
        const result = await def.run(args, env);
        return { content: [{ type: 'text', text: toText(result) }] };
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: formatError(err) }] };
      }
    }) as never
  );
}

/** Every command not marked CLI-only, as a tool with the same schema. */
export function createMcpServer(options: McpServerOptions = {}): McpServer {
  const opts = { runner: options.runner ?? defaultRunner, cwd: options.cwd ?? process.cwd() };
  const server = new McpServer({ name: 'dova', version: VERSION }, { instructions: SERVER_INSTRUCTIONS });
  for (const def of COMMANDS) {
    if (def.mcp !== false) registerTool(server, def, opts);
  }
  return server;
}
