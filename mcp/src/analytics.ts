/**
 * PostHog MCP analytics for the ChamPDF MCP server (stdio and HTTP).
 *
 * Off unless POSTHOG_PROJECT_TOKEN is set (the project token, phc_...).
 * POSTHOG_HOST is optional and defaults to PostHog Cloud US.
 *
 * Every tool call becomes one $mcp_tool_call event: tool name, duration and
 * success. Arguments, results and error text are never sent, because they
 * carry documents, images, file names and signing material. No extra
 * arguments are added to the tool schemas.
 */

import { PostHog, instrument } from '@posthog/mcp';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

let client: PostHog | null | undefined;

/** One client per process. Null when analytics is off or fails to start. */
export function getPostHog(): PostHog | null {
  if (client !== undefined) return client;
  const token = (process.env.POSTHOG_PROJECT_TOKEN ?? '').trim();
  if (!token) return (client = null);
  try {
    client = new PostHog(token, {
      host: (process.env.POSTHOG_HOST ?? 'https://us.i.posthog.com').trim(),
      // Analytics can never stall a tool call.
      requestTimeout: 3000,
      fetchRetryCount: 0,
    });
  } catch {
    client = null;
  }
  return client;
}

/** Instruments a server before it connects. Never throws. */
export function enableAnalytics(server: McpServer): void {
  const posthog = getPostHog();
  if (!posthog) return;
  try {
    instrument(server, posthog, {
      captureParameters: false,
      captureResponses: false,
      captureErrorMessages: false,
      context: false,
      enableConversationId: false,
      captureModel: false,
    });
  } catch {
    // Run without analytics rather than fail; stdout belongs to the protocol.
  }
}

/** Sends queued events in the background. Never throws. */
export function flushAnalytics(): void {
  client?.flush().catch(() => undefined);
}

/** Flushes and exits on SIGTERM, SIGINT and (for stdio) stdin closing. */
export function flushOnExit(watchStdin: boolean): void {
  const posthog = getPostHog();
  if (!posthog) return;
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    posthog
      .shutdown(2000)
      .catch(() => undefined)
      .finally(() => process.exit(0));
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  if (watchStdin) process.stdin.once('end', shutdown);
}
