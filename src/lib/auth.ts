import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execa } from 'execa';
import { PrereqError, ExternalCommandError } from './errors.js';

/**
 * The Azure DevOps AAD resource id. A token for dev.azure.com has to be
 * requested for this audience explicitly — it isn't a recognized Azure
 * cloud endpoint the way management.azure.com is. Well-known and stable,
 * not an org-specific value.
 */
export const AZURE_DEVOPS_AAD_RESOURCE = '499b84ac-1321-427f-aa17-267ca6975798';

/** Refresh this long before the token's stated expiry, so a request never starts on a token about to lapse. */
const EXPIRY_MARGIN_MS = 5 * 60 * 1000;

export interface AuthHeader {
  value: string;
  /** Where it came from, for error messages. */
  source: string;
  /** Whether invalidating and asking again could produce a different token. */
  refreshable: boolean;
  hints: string[];
}

export interface TokenProvider {
  header(): Promise<AuthHeader>;
  /** Drop any cached token, so the next header() fetches a fresh one. */
  invalidate(): void;
}

interface CachedToken {
  accessToken: string;
  /** Epoch ms. */
  expiresAt: number;
}

export interface TokenProviderOptions {
  env?: NodeJS.ProcessEnv;
  /** null disables the on-disk cache. */
  cacheFile?: string | null;
  /** Injectable so tests never spawn a real az. */
  fetchAzToken?: () => Promise<CachedToken>;
  now?: () => number;
}

export function defaultTokenCacheFile(): string {
  return path.join(os.homedir(), '.dova', 'token.json');
}

const AZ_HINTS = ['Run: az login', 'Or set AZURE_DEVOPS_EXT_PAT to a personal access token.'];

/** Parses `az account get-access-token --output json`. */
export function parseAzTokenOutput(stdout: string): CachedToken {
  let data: { accessToken?: string; expires_on?: number | string; expiresOn?: string };
  try {
    data = JSON.parse(stdout);
  } catch {
    throw new ExternalCommandError(`Could not parse the token az returned:\n${stdout.slice(0, 200)}`);
  }
  if (!data.accessToken) throw new ExternalCommandError('az returned no access token.');
  // `expires_on` (epoch seconds) is unambiguous; older az only has
  // `expiresOn`, a local-time string without a zone.
  let expiresAt: number;
  if (data.expires_on !== undefined) {
    expiresAt = Number(data.expires_on) * 1000;
  } else if (data.expiresOn) {
    expiresAt = Date.parse(data.expiresOn.replace(' ', 'T'));
  } else {
    expiresAt = Date.now() + 30 * 60 * 1000;
  }
  return { accessToken: data.accessToken, expiresAt };
}

async function fetchTokenFromAz(): Promise<CachedToken> {
  let result;
  try {
    result = await execa(
      'az',
      ['account', 'get-access-token', '--resource', AZURE_DEVOPS_AAD_RESOURCE, '--output', 'json'],
      { reject: false, env: { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' } }
    );
  } catch (err) {
    if (typeof err === 'object' && err !== null && (err as { code?: string }).code === 'ENOENT') {
      throw new PrereqError('No Azure DevOps credentials: az (Azure CLI) is not installed and AZURE_DEVOPS_EXT_PAT is not set.', [
        'Install az: https://learn.microsoft.com/cli/azure/install-azure-cli',
        'Or set AZURE_DEVOPS_EXT_PAT to a personal access token.',
      ]);
    }
    throw err;
  }
  if (result.exitCode !== 0) {
    const stderr = result.stderr.trim();
    if (/az login|aadsts|please run/i.test(stderr)) {
      throw new PrereqError('Not logged in to Azure CLI.', AZ_HINTS);
    }
    throw new ExternalCommandError(`az account get-access-token failed:\n${stderr || '(no output)'}`);
  }
  return parseAzTokenOutput(result.stdout);
}

function readCache(file: string): CachedToken | null {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<CachedToken>;
    if (typeof data.accessToken === 'string' && typeof data.expiresAt === 'number') {
      return { accessToken: data.accessToken, expiresAt: data.expiresAt };
    }
  } catch {
    // Missing or unreadable: same as no cache.
  }
  return null;
}

function writeCache(file: string, token: CachedToken): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(token), { mode: 0o600 });
  } catch {
    // A cache that can't be written only costs speed, never correctness.
  }
}

/**
 * Where dova's credentials come from, in order:
 *
 *   1. AZURE_DEVOPS_EXT_PAT (the same variable `az devops` reads), or DOVA_PAT
 *   2. SYSTEM_ACCESSTOKEN — what an Azure Pipelines job exposes
 *   3. `az account get-access-token`, cached in memory and on disk until
 *      shortly before it expires
 *
 * The disk cache is what keeps one-off CLI calls fast: the token az hands
 * out lasts about an hour, so only the first call in that hour pays for
 * starting az. The MCP server is long-lived and mostly hits the memory copy.
 */
export function createTokenProvider(opts: TokenProviderOptions = {}): TokenProvider {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  const cacheFile = opts.cacheFile === undefined ? defaultTokenCacheFile() : opts.cacheFile;
  const fetchAz = opts.fetchAzToken ?? fetchTokenFromAz;

  let memory: CachedToken | null = null;
  let inflight: Promise<CachedToken> | null = null;

  const fresh = (t: CachedToken | null): t is CachedToken => t !== null && t.expiresAt - now() > EXPIRY_MARGIN_MS;

  return {
    async header() {
      const pat = env.AZURE_DEVOPS_EXT_PAT || env.DOVA_PAT;
      if (pat) {
        return {
          value: `Basic ${Buffer.from(`:${pat}`).toString('base64')}`,
          source: 'personal access token',
          refreshable: false,
          hints: ['Check that the PAT in AZURE_DEVOPS_EXT_PAT has not expired and has the scopes this needs.'],
        };
      }
      if (env.SYSTEM_ACCESSTOKEN) {
        return {
          value: `Bearer ${env.SYSTEM_ACCESSTOKEN}`,
          source: 'SYSTEM_ACCESSTOKEN',
          refreshable: false,
          hints: ["Grant the pipeline's build service identity access to this project."],
        };
      }

      if (!fresh(memory) && cacheFile) {
        const disk = readCache(cacheFile);
        if (fresh(disk)) memory = disk;
      }
      if (!fresh(memory)) {
        // Concurrent requests share one az start rather than racing to spawn several.
        inflight ??= fetchAz().finally(() => {
          inflight = null;
        });
        memory = await inflight;
        if (cacheFile) writeCache(cacheFile, memory);
      }
      return { value: `Bearer ${memory.accessToken}`, source: 'az login', refreshable: true, hints: AZ_HINTS };
    },

    invalidate() {
      memory = null;
      if (cacheFile) {
        try {
          fs.rmSync(cacheFile, { force: true });
        } catch {
          // Nothing to do; the next read just won't find a fresh token.
        }
      }
    },
  };
}
