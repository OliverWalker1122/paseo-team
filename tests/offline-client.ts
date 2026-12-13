import { createPaseoApi, type PaseoAgentSendOptions } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";

export type SentMessage = {
  agentId: string;
  text: string;
  options: PaseoAgentSendOptions;
};

// Only replace the transport. Agent handles, host feature negotiation,
// activeTurnBehaviorForHost and outbound schema parsing run in the real SDK.
export function offlineClient(
  sent: SentMessage[],
  options: {
    provenance?: boolean;
    behaviors?: boolean;
    accept?: (message: SentMessage) => boolean;
    agents?: Map<string, Record<string, unknown>>;
    timeline?: (id: string, args: Record<string, unknown>) => unknown;
  } = {},
) {
  const client = new DaemonClient({
    url: "ws://offline.invalid",
    clientId: "offline",
  });
  Object.assign(client, {
    lastServerInfoMessage: {
      serverId: "offline",
      features: {
        agentMessageProvenance: options.provenance ?? true,
        agentActiveTurnBehaviors: options.behaviors ?? true,
        wholeTurnTimeline: true,
        entityMetadata: true,
      },
    },
    async sendNamespacedCorrelatedSessionRequest({
      message,
    }: {
      message: {
        type: string;
        agentId: string;
        patch: Record<string, unknown>;
      };
    }) {
      const agent = options.agents?.get(message.agentId);
      if (!agent || message.type !== "agent.metadata.update.request")
        throw new Error("Unexpected metadata request");
      const metadata = { ...(agent.metadata as Record<string, unknown>) };
      for (const [key, value] of Object.entries(message.patch)) {
        if (value === null) delete metadata[key];
        else metadata[key] = value;
      }
      agent.metadata = metadata;
      return { accepted: true, metadata };
    },
    async sendRequest({
      message,
    }: {
      message: PaseoAgentSendOptions & {
        type: string;
        agentId: string;
        text: string;
        requestId: string;
      };
    }) {
      const { type, agentId, requestId, ...args } = message;
      if (type === "fetch_agent_request" && options.agents)
        return { agent: options.agents.get(agentId) };
      if (type === "fetch_agent_timeline_request" && options.timeline)
        return options.timeline(agentId, args);
      if (type !== "send_agent_message_request")
        throw new Error("Unexpected RPC");
      const { text, sourceAgentId, activeTurnBehavior, messageId } = args;
      const entry = {
        agentId,
        text,
        options: {
          messageId,
          ...(sourceAgentId ? { sourceAgentId } : {}),
          ...(activeTurnBehavior ? { activeTurnBehavior } : {}),
        },
      };
      sent.push(entry);
      return { accepted: options.accept?.(entry) ?? true };
    },
  });
  return createPaseoApi(client);
}
