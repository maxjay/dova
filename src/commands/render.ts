import type { ChalkInstance } from 'chalk';
import { renderTable } from '../lib/output.js';
import type { WorkItemRef } from '../lib/work-items.js';

/** Shared bits of human output. Over MCP none of this runs — tools return the JSON. */

export { renderTable };

export function indent(text: string, by = '  '): string {
  return text
    .split('\n')
    .map((l) => (l ? by + l : l))
    .join('\n');
}

export function refLine(ref: WorkItemRef, color: ChalkInstance): string {
  const meta = [ref.type, ref.state].filter(Boolean).join('/');
  return `#${ref.id}${meta ? color.dim(` [${meta}]`) : ''} ${ref.title ?? color.dim('(title unknown)')}`;
}

export function outcomeColor(outcome: string, color: ChalkInstance): string {
  if (outcome === 'succeeded' || outcome === 'approved') return color.green(outcome);
  if (outcome === 'failed' || outcome === 'rejected' || outcome === 'broken' || outcome === 'conflicts') return color.red(outcome);
  return color.yellow(outcome);
}

export function warningsBlock(warnings: string[] | undefined, color: ChalkInstance): string[] {
  return (warnings ?? []).map((w) => color.yellow(`Warning: ${w}`));
}

export function lines(...parts: Array<string | false | null | undefined | string[]>): string {
  return parts
    .flatMap((p) => (Array.isArray(p) ? p : [p]))
    .filter((p): p is string => typeof p === 'string')
    .join('\n');
}
