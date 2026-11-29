import type { Runner } from './exec.js';
import { adoJson, adoUrl } from './rest.js';
import { memo, ONE_HOUR, FIVE_MINUTES } from './cache.js';
import { NotFoundError, UserError } from './errors.js';

export interface Identity {
  id: string;
  displayName: string;
  /** Email or UPN — what work item identity fields accept unambiguously. */
  uniqueName: string;
}

interface ConnectionData {
  authenticatedUser: {
    id: string;
    providerDisplayName: string;
    properties?: { Account?: { $value?: string } };
  };
}

interface IdentityRecord {
  id: string;
  providerDisplayName?: string;
  customDisplayName?: string;
  isActive?: boolean;
  properties?: { Account?: { $value?: string }; Mail?: { $value?: string } };
}

/** The org name from `https://dev.azure.com/{org}`, for building its vssps (identity service) URL. */
function orgName(orgUrl: string): string {
  const segment = new URL(orgUrl).pathname.split('/').filter(Boolean)[0];
  if (!segment) throw new UserError(`Can't find an organization name in "${orgUrl}".`);
  return segment;
}

/** Whoever the current credentials belong to. */
export function currentUser(runner: Runner, orgUrl: string): Promise<Identity> {
  return memo(`me:${orgUrl}`, ONE_HOUR, async () => {
    const data = await adoJson<ConnectionData>(runner, 'GET', adoUrl(orgUrl, '_apis/connectionData', { 'api-version': null }));
    const user = data.authenticatedUser;
    return {
      id: user.id,
      displayName: user.providerDisplayName,
      uniqueName: user.properties?.Account?.$value ?? user.providerDisplayName,
    };
  });
}

export function isMe(value: string): boolean {
  const v = value.trim().toLowerCase();
  return v === 'me' || v === '@me';
}

function toIdentity(record: IdentityRecord): Identity {
  const displayName = record.customDisplayName ?? record.providerDisplayName ?? record.id;
  return {
    id: record.id,
    displayName,
    uniqueName: record.properties?.Mail?.$value || record.properties?.Account?.$value || displayName,
  };
}

/**
 * A person, from whatever the caller has: "me", an email, or a display
 * name. Reviewer and assignee APIs want an identity id or an exact unique
 * name, which nobody types — this is the lookup in between.
 *
 * Several matches with one exact hit (on email or full name) resolves to
 * that one; several with none is an error listing them, so the next call
 * can name the right person.
 */
export function resolveIdentity(runner: Runner, orgUrl: string, query: string): Promise<Identity> {
  if (isMe(query)) return currentUser(runner, orgUrl);
  const q = query.trim();
  return memo(`identity:${orgUrl}:${q.toLowerCase()}`, FIVE_MINUTES, async () => {
    const url = adoUrl(`https://vssps.dev.azure.com/${encodeURIComponent(orgName(orgUrl))}`, '_apis/identities', {
      searchFilter: 'General',
      filterValue: q,
      queryMembership: 'None',
    });
    const res = await adoJson<{ value?: IdentityRecord[] }>(runner, 'GET', url);
    const matches = (res.value ?? []).filter((r) => r.isActive !== false).map(toIdentity);
    if (matches.length === 0) {
      throw new NotFoundError(`No one in this organization matches "${q}".`, ['Try their email address.']);
    }
    if (matches.length === 1) return matches[0]!;
    const lower = q.toLowerCase();
    const exact = matches.filter((m) => m.uniqueName.toLowerCase() === lower || m.displayName.toLowerCase() === lower);
    if (exact.length === 1) return exact[0]!;
    throw new UserError(`"${q}" matches ${matches.length} people — which one?`, [
      ...matches.slice(0, 10).map((m) => `${m.displayName} <${m.uniqueName}>`),
      'Pass their email address instead.',
    ]);
  });
}
