import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  threadRunStatusIsActive,
  threadRuntimeIsActive,
  type EnvironmentProject,
} from "@t3tools/client-runtime/state/models";
import {
  AgentSessionMigrationProbe,
  AuthOrchestrationReadScope,
  type AgentSessionMigrationTarget,
  type ScopedProjectRef,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  agentSessionScan,
  prepareSessionMigration,
  preflightSessionMigration,
} from "~/state/agentSessions";
import { readProject, readProjects, readThreadShell, readThreadShells } from "~/state/entities";
import { readEnvironmentScope } from "~/state/session";
import { readEnvironment, readEnvironmentProviders } from "~/state/environments";
import { environmentServerConfigsAtom } from "~/state/server";
import { environmentThreadDetails } from "~/state/threads";
import { isBuiltinSessionProvider } from "./threadExport.logic";

const isProbe = Schema.is(AgentSessionMigrationProbe);

export function migrationTemporarilyUnavailable(error: unknown) {
  // Older servers put retryable outside the defect, which the RPC decoder discards.
  if (error === "The destination is still checking its provider. Retry shortly.") return true;
  return (
    typeof error === "object" && error !== null && "retryable" in error && error.retryable === true
  );
}

function sessionEnvironment(id: EnvironmentId, operation: "import" | "source" | "target") {
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(id);
  if (config?.environment.capabilities.agentSessions !== true) return null;
  const env = readEnvironment(id);
  if (env?.connection.phase !== "connected") return null;
  if (
    operation === "target" &&
    config.environment.capabilities.agentSessionMigrationPreflight !== true
  )
    return null;
  const command =
    operation === "import"
      ? agentSessionScan
      : operation === "source"
        ? prepareSessionMigration
        : preflightSessionMigration;
  if (!appAtomRegistry.get(command.permissionAtom(id))) return null;
  const providers = (readEnvironmentProviders(id) ?? config.providers).filter((p) =>
    isBuiltinSessionProvider(p.instanceId, p.driver),
  );
  if (!providers.length) return null;
  return { label: env.label || config.environment.label || id, providers };
}

function projectTarget(
  project: EnvironmentProject,
  env: NonNullable<ReturnType<typeof sessionEnvironment>>,
) {
  return {
    ref: scopeProjectRef(project.environmentId, project.id),
    title: project.title,
    root: project.workspaceRoot,
    environment: env.label,
  };
}
export type SessionProject = ReturnType<typeof projectTarget>;

export function importTarget(ref: ScopedProjectRef) {
  const env = sessionEnvironment(ref.environmentId, "import");
  if (!env) return null;
  const project = readProject(ref);
  if (!project || project.archivedAt || project.isScratch) return null;
  return { ...projectTarget(project, env), instances: env.providers.map((p) => p.instanceId) };
}
export function projectImportTargets(refs: readonly ScopedProjectRef[]) {
  return refs.map(importTarget).filter((item) => item !== null);
}

export function migrationSource(ref: ScopedThreadRef) {
  const env = sessionEnvironment(ref.environmentId, "source");
  if (!env) return null;
  const thread = readThreadShell(ref);
  if (
    !thread ||
    thread.source?.nativeHandoffId != null ||
    thread.archivedAt ||
    thread.lineage.sideChat ||
    thread.lineage.relationshipToParent === "subagent" ||
    thread.deletedAt ||
    thread.runtime?.status === "queued" ||
    thread.latestRun?.status === "queued" ||
    !env.providers.some((p) => p.instanceId === thread.providerInstanceId)
  )
    return null;
  const projection = appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(ref))?.projection;
  if (
    projection?.thread?.nativeHandoffId != null ||
    projection?.runs.some((run) => run.status === "queued")
  )
    return null;
  const head = projection?.runs.at(-1);
  const shellId =
    thread.latestRun?.runId ?? (thread.forkedFrom?.type === "run" ? thread.forkedFrom.runId : null);
  if (head && shellId && head.id !== shellId) return null;
  const lastRunId = head?.id ?? shellId;
  const probe = {
    environmentId: ref.environmentId,
    threadId: ref.threadId,
    lastRunId,
    driver: thread.providerInstanceId,
    model: { instanceId: thread.providerInstanceId, model: thread.modelSelection.model },
  };
  if (!isProbe(probe) || thread.modelSelection.instanceId !== probe.model.instanceId) return null;
  if (thread.runtime?.activeRunId && thread.runtime.activeRunId !== lastRunId) return null;
  if (projection?.runs.some((run) => run.id !== lastRunId && threadRunStatusIsActive(run.status)))
    return null;
  return {
    ref,
    title: thread.title,
    environment: env.label,
    probe,
    running:
      threadRuntimeIsActive(thread.runtime) ||
      !!thread.runtime?.activeRunId ||
      (head != null && threadRunStatusIsActive(head.status)) ||
      !!thread.hasPendingApprovals ||
      !!thread.hasPendingUserInput,
  };
}
export type MigrationSource = NonNullable<ReturnType<typeof migrationSource>>;

export function migrationProjects(probe: AgentSessionMigrationProbe) {
  const environments = new Map<EnvironmentId, ReturnType<typeof sessionEnvironment>>();
  const targets: SessionProject[] = [];
  for (const project of readProjects()) {
    const id = project.environmentId;
    if (id === probe.environmentId || project.archivedAt || project.isScratch) continue;
    if (!environments.has(id)) environments.set(id, sessionEnvironment(id, "target"));
    const env = environments.get(id);
    if (!env) continue;
    targets.push(projectTarget(project, env));
  }
  return targets;
}

export function sameProbe(a: AgentSessionMigrationProbe, b: AgentSessionMigrationProbe) {
  return (
    a.environmentId === b.environmentId &&
    a.threadId === b.threadId &&
    a.lastRunId === b.lastRunId &&
    a.driver === b.driver &&
    a.model.instanceId === b.model.instanceId &&
    a.model.model === b.model.model
  );
}

export function sameTarget(a: AgentSessionMigrationTarget, b: AgentSessionMigrationTarget) {
  return (
    a.environmentId === b.environmentId &&
    a.projectId === b.projectId &&
    a.projectRoot === b.projectRoot &&
    a.driver === b.driver &&
    a.model.instanceId === b.model.instanceId &&
    a.model.model === b.model.model
  );
}

export function canStillMigrate(
  probe: AgentSessionMigrationProbe,
  destination: ScopedProjectRef,
  root: string,
) {
  const source = migrationSource(scopeThreadRef(probe.environmentId, probe.threadId));
  if (!source || !sameProbe(source.probe, probe)) return false;
  return migrationProjects(probe).some(
    ({ ref, root: currentRoot }) =>
      ref.environmentId === destination.environmentId &&
      ref.projectId === destination.projectId &&
      currentRoot === root,
  );
}

export function migrationLinks(ref: ScopedThreadRef) {
  const thread = readThreadShell(ref);
  if (!thread || !readEnvironmentScope(ref.environmentId, AuthOrchestrationReadScope)) return [];
  const origin = thread.source.importedFrom;
  return readThreadShells().flatMap((other) => {
    if (other.environmentId === ref.environmentId || other.deletedAt || other.archivedAt) return [];
    const from = other.source.importedFrom;
    const isSource =
      origin?.handoffId.startsWith("migration:") &&
      origin.environmentId === other.environmentId &&
      origin.threadId === other.id;
    const isCopy =
      from?.handoffId.startsWith("migration:") &&
      from.environmentId === ref.environmentId &&
      from.threadId === ref.threadId;
    if (!isSource && !isCopy) return [];
    if (!readEnvironmentScope(other.environmentId, AuthOrchestrationReadScope)) return [];
    const env = readEnvironment(other.environmentId);
    if (env?.connection.phase !== "connected") return [];
    return [
      {
        ref: scopeThreadRef(other.environmentId, other.id),
        isSource: Boolean(isSource),
        environment: env.label || other.environmentId,
        title: other.title,
      },
    ];
  });
}
