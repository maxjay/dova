import type { AnyCommand } from './define.js';
import { wiGet, wiSearch, wiCreate, wiUpdate, bug } from './work-items.js';
import { prGet, prList, prCreate, prUpdate, prThreads, status } from './pull-requests.js';
import { summarize } from './summarize.js';
import { pipelineRuns, pipelineLogs, pipelineRun, pipelineWatch } from './pipelines.js';
import { repoFind, link, unlink, branches, view, api } from './repos-branches-api.js';

/**
 * Every command dova has. The CLI and the MCP server are both built from
 * this list — adding a command here adds it to both.
 */
export const COMMANDS: AnyCommand[] = [
  status,
  prGet,
  prList,
  prCreate,
  prUpdate,
  prThreads,
  summarize,
  wiGet,
  wiSearch,
  wiCreate,
  wiUpdate,
  bug,
  view,
  pipelineRuns,
  pipelineLogs,
  pipelineRun,
  pipelineWatch,
  repoFind,
  link,
  unlink,
  branches,
  api,
];
