import { defineTool } from "@xgoose/core";
import { z } from "zod";
import { ntfyPriorities, send, type NtfyAgentStatus } from "@/shared/messages";

import { NTFY_MARKDOWN_GUIDANCE } from "@/shared/ntfyMarkdown";

export function createNtfyTool({ accountId, channels }: NtfyAgentStatus, onQueued?: (channelId: string) => void, scheduledRunId?: string, scheduledDocumentId?: string) {
  const channelIds = new Map(channels.map(({ id, name }) => [name, id]));
  const [first, ...rest] = channelIds.keys();
  if (!accountId || !first) return [];

  return [defineTool({
    name: "send_ntfy_notification",
    description: "Queue a notification for an ntfy channel by name. Call again for another notification or channel. " + NTFY_MARKDOWN_GUIDANCE,
    inputSchema: z.object({
      channel: z.enum([first, ...rest]),
      title: z.string().trim().min(1).max(80),
      message: z.string().trim().min(1).describe(NTFY_MARKDOWN_GUIDANCE),
      priority: z.enum(ntfyPriorities).optional().describe("ntfy delivery priority. The default is normal."),
    }),
    label: () => "Send ntfy notification",
    execute: async ({ channel, ...message }) => {
      const channelId = channelIds.get(channel)!;
      const receipt = await send("sw:ntfy_queue", { accountId, channelId, channelName: channel, ...message, scheduledRunId, scheduledDocumentId });
      if (receipt.queued) onQueued?.(channelId);
      return receipt;
    },
  })];
}
