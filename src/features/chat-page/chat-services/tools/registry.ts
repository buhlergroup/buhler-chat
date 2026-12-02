import "server-only";

import { NoSuchToolError, type ToolCallRepairFunction, type ToolSet } from "ai";
import type { Tool } from "@ai-sdk/provider-utils";
import { logInfo, logWarn, logError } from "@/features/common/services/logger";
import { searchDocumentsTool } from "./search-documents";
import { searchCompanyContentTool } from "./search-company-content";
import { callSubAgentTool } from "./call-sub-agent";
import { searchSubAgentTool } from "./search-sub-agent";
import { getCurrentTimeTool } from "./get-current-time";
import { extensionTool } from "./extension-tool";
import { buildExtensionToolKey } from "./tool-key";
import { mcpExtensionTools } from "./mcp-tool";
import { loadSkillTool } from "./load-skill";
import { searchPastChatsTool } from "./search-past-chats";
import { pastChatSearchAllowed, pastChatSearchEnabled, userKeyOf } from "./past-chats-search";
import { fetchSharePointFileTool, findSharePointFilesTool } from "./sharepoint-files";
import { SharePointFileSession } from "@/features/persona-page/persona-services/sharepoint-files/sharepoint-file-access";
import { readSharePointFileLimits } from "@/features/persona-page/persona-services/sharepoint-files/sharepoint-file-limits";
import { putFileIntoCodeInterpreterContainer } from "../code-interpreter-container";
import type { ToolContext } from "./tool-context";
import { compareByCodepoint } from "./stabilize-toolset";

export { buildExtensionToolKey } from "./tool-key";

/**
 * Builds the toolset for a given ToolContext.
 *
 * Keys are inserted in the canonical order defined by stabilize-toolset.ts
 * (codepoint, never locale) so that the wire representation is byte-identical
 * across requests AND across pods with different locales — this is the
 * prompt-cache stability invariant locked by the snapshot test in task 3.
 *
 * Never modifies function-registry.ts; runs in parallel with the old
 * dispatcher until task-12 cutover.
 */
export async function buildToolset(
  ctx: ToolContext
): Promise<Record<string, Tool>> {
  const entries: [string, Tool][] = [];

  // RAG search — include when the thread or persona has documents
  const hasDocuments =
    (ctx.threadDocumentIds?.length ?? 0) > 0 ||
    (ctx.personaDocumentIds?.length ?? 0) > 0;

  if (hasDocuments || ctx.searchDocumentsAlways) {
    entries.push(["search_documents", searchDocumentsTool(ctx)]);
  }

  // Company content — controlled by defaultTools toggle
  if (ctx.defaultTools?.companyContent) {
    entries.push(["search_company_content", searchCompanyContentTool(ctx)]);
  }

  // Current time — always available. Lets the model fetch the user's local
  // datetime on demand instead of baking it into the (cache-sensitive) prompt.
  entries.push(["get_current_time", getCurrentTimeTool(ctx)]);

  // The user's own earlier chats (keyword search). Present on every turn
  // while SEARCH_PAST_CHATS_ENABLED is on, so the tool list stays the same
  // from turn to turn (prompt cache). Not in a temporary chat, and not where
  // tools of other people run (pastChatSearchAllowed); both are fixed per
  // chat. Top level only: the chat's own agent (and the runtime's sub-agents,
  // which share this toolset) searches; persona sub-agent toolsets do not get
  // a second copy with its own call budget.
  if (
    (ctx.depth ?? 0) === 0 &&
    pastChatSearchEnabled() &&
    pastChatSearchAllowed({
      isTemporaryThread: ctx.isTemporaryThread,
      agentOwnerId: ctx.agentOwnerId,
      userKey: userKeyOf(ctx.user ?? ""),
      extensionOwnerIds: (ctx.extensions ?? []).map(({ extension }) => extension.userId),
    })
  ) {
    entries.push(["search_past_chats", searchPastChatsTool(ctx)]);
  }

  // Agent skills — only when the agent has skills the user may use.
  if ((ctx.skills?.length ?? 0) > 0) {
    entries.push(["load_skill", loadSkillTool(ctx)]);
  }

  // SharePoint files for the model — only when the agent links SharePoint
  // folders/files AND the code interpreter runs in this turn (the files go
  // into its container). One session per request: listing + fetch counter.
  // On the Copilot path (uploadToWorkspace) the files go to the chat's file
  // workspace instead, so the code interpreter is not needed there.
  const sharePoint = ctx.sharePointFiles;
  const toWorkspace = sharePoint?.uploadToWorkspace;
  if ((ctx.codeInterpreterAvailable || toWorkspace) && sharePoint && sharePoint.sources.length > 0) {
    const limits = readSharePointFileLimits();
    const session = new SharePointFileSession({
      sources: sharePoint.sources,
      accessToken: sharePoint.accessToken,
      limits,
      getContainerId: toWorkspace ? () => "workspace" : sharePoint.getContainerId,
      uploadToContainer: toWorkspace
        ? (_containerId, fileName, data) => toWorkspace(fileName, data)
        : putFileIntoCodeInterpreterContainer,
      threadId: ctx.threadId,
    });
    entries.push(["find_sharepoint_files", findSharePointFilesTool(session)]);
    entries.push([
      "fetch_sharepoint_file",
      fetchSharePointFileTool(session, limits, toWorkspace ? "workspace" : "code-interpreter"),
    ]);
  }

  // Sub-agent tools are always available (subject to the recursion
  // guard). There is no "fixed assignment" — any persona the user has
  // access to can be called as a sub-agent. `search_sub_agent` lets
  // the model discover candidates via `FindAllPersonaForCurrentUser`;
  // `call_sub_agent` resolves the chosen id via `findPersonaForCurrentUser`,
  // which enforces access control. Hiding the tools when the thread
  // doesn't pre-declare `subAgentIds` was a #37 regression — it
  // prevented discovery entirely. The #37 root cause was a test-fake
  // race (inline-emitted tool result fighting a local `execute`); in
  // production these are pure custom tools owned only by us.
  const includeSubAgentTools = (ctx.depth ?? 0) < 2;

  if (includeSubAgentTools) {
    entries.push(["call_sub_agent", callSubAgentTool(ctx)]);
    entries.push(["search_sub_agent", searchSubAgentTool(ctx)]);
  }

  // Dynamic extension tools — keyed by `${extensionId prefix}_${functionName}`
  // (see buildExtensionToolKey) so extensions sharing a functionName don't
  // overwrite each other's toolset entry.
  const usedExtensionKeys = new Set<string>();
  for (const { extension, headerSecrets, mcp, personaId } of ctx.extensions ?? []) {
    // Remote MCP server: its tools come from the server, not from functions.
    if (extension.kind === "mcp") {
      if (!mcp) continue;
      for (const [key, t] of await mcpExtensionTools(extension, mcp, undefined, personaId, ctx.mcpOutputLimit)) {
        if (usedExtensionKeys.has(key)) {
          logWarn("buildToolset: duplicate extension tool key, keeping first registration", {
            key,
            extensionId: extension.id,
          });
          continue;
        }
        usedExtensionKeys.add(key);
        entries.push([key, t]);
      }
      continue;
    }
    for (const functionDef of extension.functions) {
      try {
        const parsedFunction = JSON.parse(functionDef.code) as {
          name?: string;
          description: string;
          parameters: any;
        };

        // The code parsed as JSON, but that doesn't guarantee it has the
        // shape we need — a malformed/hand-edited extension can produce
        // valid JSON with a missing or non-string "name". Check for that
        // explicitly instead of letting buildExtensionToolKey throw into
        // the catch below, which would mislabel a schema problem as a
        // JSON parse failure.
        if (typeof parsedFunction?.name !== "string" || parsedFunction.name.length === 0) {
          logError("buildToolset: extension function code has no valid \"name\"", {
            extensionId: extension.id,
            functionDefId: functionDef.id,
          });
          continue;
        }

        const key = buildExtensionToolKey(extension.id, parsedFunction.name);
        if (usedExtensionKeys.has(key)) {
          // Only reachable if two extensions share both the same 8-char id
          // prefix AND the same function name (negligible per the id-space
          // argument on buildExtensionToolKey above), or one extension
          // defines the same function name twice — a config-time authoring
          // mistake, not a per-request incident. Keep the first
          // registration deterministically instead of silently
          // overwriting it.
          logWarn("buildToolset: duplicate extension tool key, keeping first registration", {
            key,
            extensionId: extension.id,
            functionName: parsedFunction.name,
          });
          continue;
        }
        usedExtensionKeys.add(key);
        const t = extensionTool(functionDef, parsedFunction as { name: string; description: string; parameters: any }, {
          extension,
          headerSecrets,
        });
        entries.push([key, t]);
      } catch (error) {
        logError("buildToolset: failed to parse extension function", {
          extensionId: extension.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  // Codepoint order for prompt-cache stability. localeCompare would make the
  // tool order depend on the pod's locale/ICU build — see stabilize-toolset.ts.
  entries.sort(([a], [b]) => compareByCodepoint(a, b));

  const toolset: Record<string, Tool> = {};
  for (const [name, t] of entries) {
    // Cheap runtime guard for the load-bearing, otherwise-silent invariant
    // documented on buildExtensionToolKey: no extension key should ever
    // collide with a built-in tool key (or, in principle, another
    // extension key that slipped past the usedExtensionKeys dedupe
    // above). Log instead of silently letting the later entry shadow the
    // earlier one.
    if (Object.prototype.hasOwnProperty.call(toolset, name)) {
      logWarn("buildToolset: tool key collision at final assembly, later registration wins", {
        key: name,
        depth: ctx.depth ?? 0,
      });
    }
    toolset[name] = t;
  }

  logInfo("buildToolset: built", {
    keys: Object.keys(toolset),
    depth: ctx.depth ?? 0,
  });

  return toolset;
}

/**
 * Repairs a bare, pre-namespacing extension tool name — as persisted in
 * thread history from before this file started keying extension tools as
 * `${8-char-id-prefix}_${functionName}` (see buildExtensionToolKey) — into
 * the namespaced key currently registered for it.
 *
 * When a user resumes an old thread and the model echoes a tool name from
 * that history (e.g. plain "aisearch"), the AI SDK looks it up in the
 * current toolset, finds nothing, and throws NoSuchToolError — killing the
 * turn. This only repairs the call when EXACTLY ONE currently active tool
 * key matches `^[A-Za-z0-9]{8}_<bareName>$`; with zero or multiple matches
 * there's no safe unique target, so it returns null and lets the AI SDK
 * surface its normal error instead of guessing which extension the model
 * meant.
 *
 * MIGRATION-SCOPED: extension tool keys started being namespaced on
 * 2026-08-24. Every turn from that point on persists a namespaced name, so
 * this only earns its keep for threads with tool-call history from before
 * that date. Safe to delete once those pre-namespacing threads have aged
 * out of practical relevance (retention policy / thread archival, not a
 * fixed date — check before removing that no such history is still live).
 */
export const repairExtensionToolCall: ToolCallRepairFunction<ToolSet> = async ({
  toolCall,
  tools,
  error,
}) => {
  if (!NoSuchToolError.isInstance(error)) return null;

  const bareName = toolCall.toolName;
  const escapedName = bareName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`^[A-Za-z0-9]{8}_${escapedName}$`);
  const matches = Object.keys(tools).filter((key) => pattern.test(key));

  if (matches.length !== 1) return null;

  logInfo("repairExtensionToolCall: repaired bare pre-namespacing extension tool name", {
    bareName,
    repairedTo: matches[0],
  });

  return { ...toolCall, toolName: matches[0] };
};
