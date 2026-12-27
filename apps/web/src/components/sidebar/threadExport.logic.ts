import {
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  OrchestrationV2RpcSchemas,
} from "@t3tools/contracts";
import {
  threadRunStatusIsActive,
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import * as Schema from "effect/Schema";

export function isBuiltinSessionProvider(instanceId: string, driver: string) {
  switch (driver) {
    case "codex":
    case "pi":
    case "opencode":
    case "antigravity":
      return instanceId === driver;
    case "claudeAgent":
      return instanceId === "claude";
    default:
      return false;
  }
}

const validRunId = Schema.is(
  OrchestrationV2RpcSchemas.exportCodexCopy.input.fields.expectedLastRunId,
);
export const validCodexCopy = Schema.is(OrchestrationV2RpcSchemas.exportCodexCopy.output);

export function idleCodexThread(thread: EnvironmentThreadShell) {
  return (
    !thread.archivedAt &&
    !thread.deletedAt &&
    !threadRuntimeIsActive(thread.runtime) &&
    !thread.runtime?.activeRunId &&
    !thread.hasPendingApprovals &&
    !thread.hasPendingUserInput &&
    !thread.pendingSubagentRequest
  );
}

export function codexCopyRunId(
  shell: Pick<EnvironmentThreadShell, "activeProviderThreadId" | "forkedFrom"> & {
    readonly latestRun: { readonly runId: OrchestrationV2Run["id"] } | null;
  },
  projection:
    | {
        readonly runs: ReadonlyArray<
          Pick<
            OrchestrationV2Run,
            "providerInstanceId" | "id" | "status" | "providerTurnId" | "providerThreadId"
          >
        >;
        readonly subagents: ReadonlyArray<Pick<OrchestrationV2Subagent, "status">>;
      }
    | undefined,
) {
  const last = projection?.runs.at(-1);
  if (
    !projection ||
    !last ||
    !shell.activeProviderThreadId ||
    !last.providerTurnId?.trim() ||
    last.providerInstanceId !== "codex" ||
    !validRunId(last.id) ||
    last.status === "rolled_back"
  )
    return null;
  // Ice's shell reports only local runs. A new fork can still end at the inherited run.
  if (shell.latestRun) {
    if (shell.latestRun.runId !== last.id || last.providerThreadId !== shell.activeProviderThreadId)
      return null;
  } else if (shell.forkedFrom?.type !== "run" || shell.forkedFrom.runId !== last.id) return null;
  if (projection.runs.some(({ status }) => threadRunStatusIsActive(status))) return null;
  if (
    projection.subagents.some(
      ({ status }) => status === "pending" || status === "running" || status === "waiting",
    )
  )
    return null;
  return last.id;
}
