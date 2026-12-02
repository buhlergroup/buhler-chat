import "server-only";

import type { DefaultTools } from "@/features/chat-page/chat-services/models";
import type { ExtensionModel } from "@/features/extensions-page/extension-services/models";
import type { McpConnectionOptions } from "@/features/extensions-page/extension-services/mcp/mcp-client";
import type { PersonaSkillModel } from "@/features/persona-page/persona-services/skills/skill-models";
import type { PersonaFileSourceModel } from "@/features/persona-page/persona-services/sharepoint-files/sharepoint-file-models";

/**
 * Context threaded through buildToolset and every tool execute closure.
 * Constructed once per request at the callsite that owns the chat thread.
 */
export interface ToolContext {
  /**
   * The authenticated user's e-mail (the chat route passes ThreadContext
   * user.id, which is the e-mail). Its sha256 hash is the user's partition key.
   */
  user: string;
  /** ID of the current chat thread. */
  threadId: string;
  /** Document IDs attached to this thread (for RAG search filter). */
  threadDocumentIds: string[];
  /** Persona-level document IDs (may overlap with thread docs). */
  personaDocumentIds: string[];
  /** Feature toggles derived from the persona / thread settings. */
  defaultTools: DefaultTools;
  /**
   * The user's local datetime as an ISO 8601 string with UTC offset
   * (e.g. "2026-05-29T19:40:00.123+02:00"), forwarded by the browser via the
   * `x-client-datetime` header. The `get_current_time` tool returns it so the
   * model answers in the user's local time; falls back to server UTC.
   */
  clientDateTime?: string;
  /**
   * Extension records resolved at the callsite (headers already in secrets).
   * Only extensions that passed the access rule in extension-access.ts.
   * `mcp` holds the connection (URL, secret headers, OAuth) of a Remote MCP
   * extension; it carries secret values and must never be logged.
   */
  extensions: Array<{
    extension: ExtensionModel;
    headerSecrets: Record<string, string>;
    mcp?: McpConnectionOptions;
    /** Agent that granted access; carried into the per-user "Connect" action. */
    personaId?: string;
  }>;
  /**
   * IDs of the sub-agents (child personas) configured on this thread or
   * agent. `call_sub_agent` can reach any agent the user can open, but only
   * these run with their own extensions.
   */
  subAgentIds?: string[];
  /**
   * Cap on MCP tool output characters. Unset: the default (100,000). The
   * Copilot path passes Infinity: its tool adapter writes large results to a
   * workspace file instead.
   */
  mcpOutputLimit?: number;
  /**
   * Copilot path: search_documents is always built; the Copilot turn
   * (copilot-runtime/chat-turn.ts) offers it only with indexed or agent
   * documents or with uploads the agent can index (index_document).
   */
  searchDocumentsAlways?: boolean;
  /** True in a temporary chat: search_past_chats is not offered there. */
  isTemporaryThread?: boolean;
  /**
   * The user id (partition key) of the owner of the chat's agent. Undefined
   * for a chat without an agent. search_past_chats is not offered when
   * another user's agent runs extensions or MCP tools in the chat.
   */
  agentOwnerId?: string;
  /**
   * Recursion guard for buildToolset.
   * 0 = top-level call; sub-agent contexts use depth + 1.
   * Max depth before tools are omitted: 2.
   */
  depth?: number;
  /**
   * Skills of the agent that runs this turn, already filtered by the access
   * rule (loadUsableSkills). Registers `load_skill` when non-empty.
   */
  skills?: PersonaSkillModel[];
  /**
   * Names of the skills whose zip is attached to this turn's code
   * interpreter container. load_skill tells the model how to unpack them.
   */
  skillsInCodeInterpreter?: string[];
  /**
   * True when the code interpreter runs in this turn (the effective toggle,
   * after the provider check), not the thread's stored default.
   */
  codeInterpreterAvailable?: boolean;
  /**
   * SharePoint folders/files linked to the agent, for find_sharepoint_files
   * and fetch_sharepoint_file. Registered only with codeInterpreterAvailable.
   * Not passed on to sub-agents.
   */
  sharePointFiles?: {
    sources: PersonaFileSourceModel[];
    /** The chatting user's delegated Graph token. */
    accessToken: string;
    /**
     * The code interpreter container of this turn. A getter: the route
     * creates the container after the toolset is built.
     */
    getContainerId: () => string | undefined;
    /**
     * Copilot path: fetched files go to the chat's file workspace
     * (/workspace/sharepoint/) instead of the code interpreter container.
     */
    uploadToWorkspace?: (fileName: string, data: Buffer) => Promise<{ path: string }>;
  };
}

/**
 * The configured sub-agents of a context: those on the thread (or, one level
 * down, on the calling agent). The model picks `agent_id`, and tool output
 * can steer the model, so an agent outside this set runs without extensions
 * even when the user can open it.
 */
export function allowedSubAgentIds(ctx: Pick<ToolContext, "subAgentIds">): ReadonlySet<string> {
  return new Set((ctx.subAgentIds ?? []).filter((id) => typeof id === "string" && id.length > 0));
}
