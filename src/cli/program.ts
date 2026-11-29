import fs from 'node:fs';
import { Command } from 'commander';
import { z } from 'zod';
import { COMMANDS } from '../commands/index.js';
import type { AnyCommand, Env } from '../commands/define.js';
import { applyShape, coerceValues, kebab, type FieldInfo } from './schema.js';
import { defaultRunner } from '../lib/exec.js';
import { emit, getColor } from '../lib/output.js';
import { isInteractive, setNonInteractive } from '../lib/interactive.js';
import { readTextArg } from '../lib/stdin.js';
import { openInBrowser } from '../lib/browser.js';
import { NotFoundError, UserError } from '../lib/errors.js';
import { registerCompletionCommand } from './completion.js';
import { registerInstructionsCommand } from './instructions.js';
import { registerMcpCommand } from './mcp.js';

import { VERSION } from '../version.js';

const GROUPS: Record<string, string> = {
  pr: 'Pull requests: read, list, create, update, review threads',
  wi: 'Work items: read, search, create, update',
  pipeline: 'Pipelines: runs, failure logs, queue, wait',
  repo: 'Repositories',
};

/** Flags dova adds to every command on the CLI; never part of a command's own schema. */
interface OutputOpts {
  json?: string | boolean;
  jq?: string;
  web?: boolean;
  color?: boolean;
  input?: boolean;
}

/**
 * Free text on stdin: any string argument given as `-` is read from
 * stdin, so text with quotes, `$` or backticks never passes through a
 * shell. Only one argument can claim stdin per call.
 */
async function substituteStdin(fields: FieldInfo[], values: Record<string, unknown>): Promise<void> {
  const fromStdin = fields.filter((f) => f.kind === 'string' && values[f.key] === '-');
  if (fromStdin.length > 1) {
    throw new UserError(`Only one argument can read stdin; got ${fromStdin.map((f) => `--${kebab(f.key)}`).join(', ')}.`);
  }
  const field = fromStdin[0];
  if (field) values[field.key] = await readTextArg('-', { what: field.key });
}

function validationError(def: AnyCommand, error: z.ZodError): UserError {
  const positionals = def.positionals ?? [];
  return new UserError(
    `Invalid arguments for "dova ${def.path.join(' ')}".`,
    error.issues.map((issue) => {
      const key = String(issue.path[0] ?? '');
      const name = positionals.includes(key) ? `<${kebab(key)}>` : `--${kebab(key)}`;
      return `${key ? `${name}: ` : ''}${issue.message}`;
    })
  );
}

function attach(parent: Command, def: AnyCommand, groups: Map<string, Command>): void {
  let host = parent;
  for (const segment of def.path.slice(0, -1)) {
    let group = groups.get(segment);
    if (!group) {
      group = host.command(segment).description(GROUPS[segment] ?? segment);
      groups.set(segment, group);
    }
    host = group;
  }

  const cmd = host.command(def.path[def.path.length - 1]!).description(def.summary);
  if (def.description) cmd.addHelpText('after', `\n${def.description}`);
  const fields = applyShape(cmd, def.args, def.positionals ?? []);
  cmd.option('--json [fields]', 'print JSON, optionally only these comma-separated top-level fields');
  cmd.option('--jq <expression>', 'filter the JSON through jq (needs --json)');
  if (def.webUrl) cmd.option('-w, --web', 'open it in the browser instead');
  cmd.option('--no-color', 'no colors (also: $NO_COLOR)');
  cmd.option('--no-input', 'never prompt (implied without a terminal, or with $DOVA_NO_INPUT)');

  cmd.action(async (...actionArgs: unknown[]) => {
    const command = actionArgs[actionArgs.length - 1] as Command;
    const opts = command.opts() as Record<string, unknown> & OutputOpts;
    if (opts.input === false) setNonInteractive(true);

    const raw: Record<string, unknown> = { ...opts };
    (def.positionals ?? []).forEach((name, i) => {
      const value = actionArgs[i];
      if (value !== undefined && !(Array.isArray(value) && value.length === 0)) raw[name] = value;
    });
    await substituteStdin(fields, raw);
    const values = coerceValues(fields, raw, (p) => fs.readFileSync(p, 'utf8'));
    const parsed = z.object(def.args).safeParse(values);
    if (!parsed.success) throw validationError(def, parsed.error);

    const color = getColor(opts.color === false);
    const env: Env = {
      runner: defaultRunner,
      cwd: process.cwd(),
      interactive: isInteractive(),
      progress: (message) => {
        if (process.stderr.isTTY) process.stderr.write(`${color.dim(message)}\n`);
      },
    };
    const result = await def.run(parsed.data, env);

    if (opts.web) {
      const url = def.webUrl?.(result);
      if (!url) throw new NotFoundError('Nothing to open in the browser.');
      await openInBrowser(url);
      return;
    }
    await emit(result as object, opts, () => {
      process.stdout.write(`${def.render ? def.render(result, color) : JSON.stringify(result, null, 2)}\n`);
    });
    const code = def.exitCode?.(result);
    if (code) process.exitCode = code;
  });
}

export function buildProgram(): Command {
  const program = new Command();
  program
    .name('dova')
    .description('Azure DevOps from the terminal and over MCP — work items, pull requests, pipelines, repos. Context comes from the git remote.')
    .version(VERSION)
    .showHelpAfterError(true)
    // Throw instead of exiting, so index.ts owns exit codes.
    .exitOverride();

  const groups = new Map<string, Command>();
  for (const def of COMMANDS) {
    if (def.cli !== false) attach(program, def, groups);
  }

  registerMcpCommand(program);
  registerInstructionsCommand(program);
  registerCompletionCommand(program);
  return program;
}
