import { Option, type Command } from 'commander';
import type { z } from 'zod';
import { UserError } from '../lib/errors.js';

/**
 * Turns a command's zod shape into commander arguments and options.
 *
 *   string / enum      --name <value>          (enum values become choices)
 *   number             --name <n>
 *   boolean            --name, or --no-name when it defaults to true
 *   array of scalars   --name <values...>
 *   object / record    --name <json>           (inline JSON, or @file.json)
 *
 * Positionals become `<arg>` / `[arg]`, and an array positional is
 * variadic. camelCase keys are kebab-cased (`assignedTo` → `--assigned-to`),
 * and commander hands them back camelCased, so parsed options line up with
 * the schema keys again for validation.
 */

type ZodDef = { type: string; innerType?: ZodAny; element?: ZodAny; entries?: Record<string, string>; defaultValue?: unknown; options?: ZodAny[] };
type ZodAny = { _zod: { def: ZodDef }; description?: string };

export type FieldKind = 'string' | 'number' | 'boolean' | 'array' | 'json';

export interface FieldInfo {
  key: string;
  kind: FieldKind;
  /** For arrays: what each element is. */
  elementKind?: 'string' | 'number';
  optional: boolean;
  hasDefault: boolean;
  defaultValue?: unknown;
  choices?: string[];
  description: string;
}

function unwrap(schema: ZodAny): { inner: ZodAny; optional: boolean; hasDefault: boolean; defaultValue?: unknown; description?: string } {
  let current = schema;
  let optional = false;
  let hasDefault = false;
  let defaultValue: unknown;
  let description = schema.description;
  for (;;) {
    const def = current._zod.def;
    if (def.type === 'optional' || def.type === 'nullable') optional = true;
    else if (def.type === 'default') {
      hasDefault = true;
      defaultValue = typeof def.defaultValue === 'function' ? (def.defaultValue as () => unknown)() : def.defaultValue;
    } else break;
    current = def.innerType!;
    description ??= current.description;
  }
  return { inner: current, optional, hasDefault, defaultValue, description };
}

function scalarKind(schema: ZodAny): 'string' | 'number' | 'boolean' | null {
  const t = schema._zod.def.type;
  if (t === 'string' || t === 'enum' || t === 'literal') return 'string';
  if (t === 'number' || t === 'int' || t === 'bigint') return 'number';
  if (t === 'boolean') return 'boolean';
  if (t === 'union') {
    // id-like unions (number | string) are taken as strings on the CLI; zod coerces nothing, so they stay strings.
    const kinds = new Set((schema._zod.def.options ?? []).map(scalarKind));
    if (kinds.has('string')) return 'string';
    if (kinds.size === 1 && kinds.has('number')) return 'number';
  }
  return null;
}

export function describeField(key: string, schema: z.ZodType): FieldInfo {
  const { inner, optional, hasDefault, defaultValue, description } = unwrap(schema as unknown as ZodAny);
  const def = inner._zod.def;
  const base = { key, optional: optional || hasDefault, hasDefault, defaultValue, description: description ?? '' };
  if (def.type === 'array') {
    const el = scalarKind(def.element!);
    if (el === 'string' || el === 'number') return { ...base, kind: 'array', elementKind: el };
    return { ...base, kind: 'json' };
  }
  const scalar = scalarKind(inner);
  if (scalar) {
    return { ...base, kind: scalar, ...(def.type === 'enum' && def.entries ? { choices: Object.values(def.entries) } : {}) };
  }
  return { ...base, kind: 'json' };
}

export function kebab(key: string): string {
  return key.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

export function applyShape(cmd: Command, shape: z.ZodRawShape, positionals: string[]): FieldInfo[] {
  const fields = Object.entries(shape).map(([key, schema]) => describeField(key, schema as z.ZodType));
  for (const name of positionals) {
    const f = fields.find((x) => x.key === name)!;
    const variadic = f.kind === 'array' ? '...' : '';
    const label = kebab(name) + variadic;
    cmd.argument(f.optional ? `[${label}]` : `<${label}>`, f.description);
  }
  for (const f of fields) {
    if (positionals.includes(f.key)) continue;
    const flag = `--${kebab(f.key)}`;
    let option: Option;
    if (f.kind === 'boolean') {
      if (!f.hasDefault) {
        // No default means "leave it alone" is a third answer, so both spellings exist: --draft / --no-draft.
        // Order matters: commander defaults --x to true when --no-x is registered first.
        cmd.addOption(new Option(flag, f.description));
        cmd.addOption(new Option(`--no-${kebab(f.key)}`, `set ${f.key} to false`));
        continue;
      }
      option = f.defaultValue === true ? new Option(`--no-${kebab(f.key)}`, f.description) : new Option(flag, f.description);
    } else if (f.kind === 'array') {
      option = new Option(`${flag} <values...>`, f.description);
    } else if (f.kind === 'json') {
      option = new Option(`${flag} <json>`, `${f.description}${f.description ? ' ' : ''}(JSON, or @file.json)`);
    } else {
      option = new Option(`${flag} <${f.kind === 'number' ? 'n' : 'value'}>`, f.description);
      if (f.choices) option.choices(f.choices);
    }
    if (f.hasDefault && f.kind !== 'boolean' && f.defaultValue !== undefined && !(Array.isArray(f.defaultValue) && f.defaultValue.length === 0)) {
      option.default(f.defaultValue);
    }
    cmd.addOption(option);
  }
  return fields;
}

function parseJsonValue(key: string, raw: string, readFile: (path: string) => string): unknown {
  const text = raw.startsWith('@') ? readFile(raw.slice(1)) : raw;
  try {
    return JSON.parse(text);
  } catch {
    throw new UserError(`--${kebab(key)} must be JSON.`, [`Got: ${raw.slice(0, 80)}`]);
  }
}

/** commander's strings → values of the types the schema expects. */
export function coerceValues(fields: FieldInfo[], raw: Record<string, unknown>, readFile: (path: string) => string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    const value = raw[f.key];
    if (value === undefined) continue;
    if (f.kind === 'number') out[f.key] = Number(value);
    else if (f.kind === 'array' && f.elementKind === 'number') out[f.key] = (value as string[]).map(Number);
    else if (f.kind === 'json') out[f.key] = typeof value === 'string' ? parseJsonValue(f.key, value, readFile) : value;
    else out[f.key] = value;
  }
  return out;
}
