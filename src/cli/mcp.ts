import type { Command } from 'commander';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createMcpServer } from '../mcp/server.js';
import { setNonInteractive } from '../lib/interactive.js';

/**
 * `dova mcp` — the same commands, served as MCP tools over stdio.
 *
 * Long-lived for as long as the client keeps it open, which is the point:
 * the Azure DevOps token, who-am-I, teams, repo lists and work item type
 * metadata are fetched once and reused by every tool call after.
 */
export function registerMcpCommand(program: Command): void {
  program
    .command('mcp')
    .description('Serve every dova command as an MCP tool over stdio (e.g. claude mcp add dova -- dova mcp)')
    .action(async () => {
      // stdin is the protocol now; nothing may ever prompt on it.
      setNonInteractive(true);
      const server = createMcpServer();
      await server.connect(new StdioServerTransport());
      // Keep running until the client closes stdin.
      await new Promise<void>((resolve) => {
        process.stdin.on('close', resolve);
        process.stdin.on('end', resolve);
      });
    });
}
