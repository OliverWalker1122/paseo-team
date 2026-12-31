import {
  TEAM_DISPATCHED_METADATA_KEY,
  TEAM_ROLE_LABEL_KEY,
  TEAM_SUBAGENT_METADATA_KEY,
} from "./contracts.ts";

export function readTeamRoleLabel(labels?: Record<string, string> | null) {
  const raw = labels?.[TEAM_ROLE_LABEL_KEY] || labels?.role;
  const role = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  switch (role) {
    case "developer":
    case "devops":
    case "expert":
    case "plan-reviewer":
    case "code-reviewer":
      return role;
    default:
      return null;
  }
}

// A title alone is never proof of team membership.
export function hasTeamSubagentIdentity(
  metadata?: Record<string, unknown> | null,
  labels?: Record<string, string> | null,
): boolean {
  return (
    metadata?.[TEAM_SUBAGENT_METADATA_KEY] === true ||
    metadata?.[TEAM_DISPATCHED_METADATA_KEY] === true ||
    readTeamRoleLabel(labels) !== null
  );
}

export function canLinkTeamWorkspaces(
  child: {
    workspaceId: string | null;
    isTeamSubagent: boolean;
    isTeamEnabled: boolean;
  },
  parentWorkspaceId?: string | null,
): boolean {
  return (
    !child.workspaceId ||
    !parentWorkspaceId ||
    child.workspaceId === parentWorkspaceId ||
    (child.isTeamSubagent && !child.isTeamEnabled)
  );
}

type WorkspaceAgentListFn<TOptions extends object, TResult> = (
  options?: TOptions & { includeBackground?: boolean },
) => Promise<TResult>;

export async function listWorkspaceAgents<TOptions extends object, TResult>(
  paseo: {
    agents: {
      list: WorkspaceAgentListFn<TOptions, TResult>;
    };
  },
  options: NoInfer<TOptions>,
): Promise<TResult> {
  const withBackground = { ...options, includeBackground: true };
  try {
    return await paseo.agents.list(withBackground);
  } catch (error) {
    if (!/Update the host to use background workspaces/i.test(String(error)))
      throw error;
    return paseo.agents.list(options);
  }
}
