import type { Runner, RestMethod } from './exec.js';
import { ExternalCommandError, NotFoundError, UserError } from './errors.js';

export const API_VERSION = '7.1';

type QueryValue = string | number | boolean | undefined | null;

/**
 * `{base}/{path}?api-version=7.1&...`. Path segments are the caller's to
 * encode (project and team names can contain spaces); query values are
 * encoded here, and undefined/null ones are dropped so callers can pass
 * optional filters straight through.
 */
export function adoUrl(base: string, path: string, query: Record<string, QueryValue> = {}): string {
  const trimmedBase = base.replace(/\/+$/, '');
  const trimmedPath = path.replace(/^\/+/, '');
  const url = new URL(trimmedPath ? `${trimmedBase}/${trimmedPath}` : trimmedBase);
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    url.searchParams.set(key, String(value));
  }
  // An explicit `'api-version': null` means the endpoint is unversioned (connectionData).
  if (!url.searchParams.has('api-version') && !('api-version' in query)) url.searchParams.set('api-version', API_VERSION);
  return url.toString();
}

/** `{orgUrl}/{project}` with the project encoded — the base for every project-scoped API. */
export function projectBase(orgUrl: string, project: string): string {
  return `${orgUrl}/${encodeURIComponent(project)}`;
}

/** The `message` Azure DevOps puts in every error body, when there is one. */
function adoErrorMessage(text: string): string | null {
  try {
    const body = JSON.parse(text) as { message?: string };
    if (body.message) return body.message;
  } catch {
    // Not JSON — fall through to the raw text.
  }
  const trimmed = text.trim();
  return trimmed ? trimmed.slice(0, 500) : null;
}

export interface AdoRequestOptions {
  body?: unknown;
  contentType?: string;
  /** Message for a 404, instead of the generic one. */
  notFound?: string;
}

/**
 * One Azure DevOps REST call, parsed. 404 becomes NotFoundError, 400 a
 * UserError (it's nearly always a bad value the caller passed — an
 * unknown state, a field that doesn't exist), anything else an
 * ExternalCommandError carrying Azure DevOps's own message.
 */
export async function adoJson<T>(runner: Runner, method: RestMethod, url: string, opts: AdoRequestOptions = {}): Promise<T> {
  const res = await runner.rest({ method, url, body: opts.body, contentType: opts.contentType });
  if (res.status === 404) {
    throw new NotFoundError(opts.notFound ?? adoErrorMessage(res.text) ?? `Not found: ${method} ${url}`);
  }
  if (res.status >= 400) {
    const message = adoErrorMessage(res.text) ?? '(no message)';
    if (res.status === 400) throw new UserError(message);
    throw new ExternalCommandError(`Azure DevOps returned ${res.status} for ${method} ${url}:\n${message}`);
  }
  if (!res.text.trim()) return undefined as T;
  try {
    return JSON.parse(res.text) as T;
  } catch {
    throw new ExternalCommandError(`Could not parse the response from ${method} ${url}:\n${res.text.slice(0, 300)}`);
  }
}

/** Like adoJson, for endpoints that return plain text (build logs). */
export async function adoText(runner: Runner, url: string, opts: { notFound?: string } = {}): Promise<string> {
  const res = await runner.rest({ method: 'GET', url, accept: 'text/plain' });
  if (res.status === 404) throw new NotFoundError(opts.notFound ?? `Not found: ${url}`);
  if (res.status >= 400) {
    throw new ExternalCommandError(`Azure DevOps returned ${res.status} for GET ${url}:\n${adoErrorMessage(res.text) ?? ''}`);
  }
  return res.text;
}

/** Most list endpoints wrap results as `{ count, value: [...] }`. */
export async function adoList<T>(runner: Runner, url: string, opts: AdoRequestOptions = {}): Promise<T[]> {
  const res = await adoJson<{ value?: T[] } | undefined>(runner, 'GET', url, opts);
  return res?.value ?? [];
}
