import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";

import type { DraftId, DraftSessionState } from "../../composerDraftStore";
import type { EnvironmentPresentation } from "../../state/environments";
import type { ThreadRouteTarget } from "../../threadRoutes";

export function environmentHost(environment: EnvironmentPresentation) {
  const profile = Option.getOrNull(environment.entry.profile);
  if (profile?._tag === "SshConnectionProfile") {
    return [profile.target.alias, profile.target.hostname].filter(Boolean).join(" · ");
  }
  const host = environment.displayUrl && URL.parse(environment.displayUrl)?.host;
  const label = environment.serverConfig?.environment.label;
  return [label !== environment.label && label, host].filter(Boolean).join(" · ");
}

export function environmentSegments(
  ids: readonly EnvironmentId[],
  pinned: readonly string[],
  current: EnvironmentId,
  width: number,
) {
  const capacity =
    ids.length <= Math.floor((width - 80) / 82)
      ? ids.length
      : Math.max(2, Math.floor((width - 117) / 82));
  const preferred = ids
    .filter((id) => pinned.includes(id))
    .sort((a, b) => pinned.indexOf(a) - pinned.indexOf(b));
  const shown = [...preferred, ...ids.filter((id) => !pinned.includes(id))].slice(0, capacity);
  if (ids.includes(current) && !shown.includes(current)) shown[shown.length - 1] = current;
  return { shown, hidden: ids.filter((id) => !shown.includes(id)) };
}

export interface EnvironmentHistory {
  readonly current: EnvironmentId | null;
  readonly previous: EnvironmentId | null;
  readonly lastThread: ReadonlyMap<EnvironmentId, ThreadId>;
}

export function rememberEnvironment(
  history: EnvironmentHistory,
  environmentId: EnvironmentId,
  threadId: ThreadId,
): EnvironmentHistory {
  if (history.current === environmentId && history.lastThread.get(environmentId) === threadId) {
    return history;
  }
  return {
    current: environmentId,
    previous: history.current === environmentId ? history.previous : history.current,
    lastThread: new Map(history.lastThread).set(environmentId, threadId),
  };
}

export interface EnvironmentSummary {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly host: string;
  readonly online: boolean;
  readonly approvals: number;
  readonly running: number;
  readonly recent: {
    readonly target: ThreadRouteTarget;
    readonly title: string;
    readonly project: EnvironmentProject | null;
  } | null;
  readonly projects: readonly EnvironmentProject[];
}

export function summarizeEnvironment(
  environment: EnvironmentPresentation,
  lastThread: ThreadId | undefined,
  threads: readonly EnvironmentThreadShell[],
  drafts: readonly (DraftSessionState & { draftId: DraftId })[],
  projects: readonly EnvironmentProject[],
): EnvironmentSummary {
  const { environmentId, label } = environment;
  let approvals = 0;
  let running = 0;
  let latest: EnvironmentThreadShell | undefined;
  let remembered: EnvironmentThreadShell | undefined;
  for (const thread of threads) {
    if (thread.environmentId !== environmentId || thread.deletedAt != null) continue;
    if (thread.id === lastThread) remembered = thread;
    if (
      !latest ||
      (thread.lastVisitedAt ?? thread.updatedAt) > (latest.lastVisitedAt ?? latest.updatedAt)
    )
      latest = thread;
    if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") approvals++;
    else if (thread.runtime?.status === "running" && !thread.blockedOnThreadWait) running++;
  }
  const sessions = drafts.filter(
    (draft) => draft.environmentId === environmentId && !draft.promotedTo,
  );
  const priorDraft = sessions.find((draft) => draft.threadId === lastThread);
  const draft =
    priorDraft ?? sessions.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  const thread = remembered ?? latest;
  const useDraft =
    draft &&
    (priorDraft !== undefined || (!remembered && (!thread || draft.createdAt > thread.updatedAt)));
  const projectId = useDraft ? draft.projectId : thread?.projectId;
  const localProjects = projects.filter((project) => project.environmentId === environmentId);
  const project = localProjects.find((item) => item.id === projectId) ?? null;
  return {
    environmentId,
    label: label || environmentId,
    host: environmentHost(environment),
    online: environment.connection.phase === "connected",
    approvals,
    running,
    recent: useDraft
      ? { target: { kind: "draft", draftId: draft.draftId }, title: "", project }
      : thread
        ? {
            target: { kind: "server", threadRef: scopeThreadRef(environmentId, thread.id) },
            title: thread.title,
            project,
          }
        : null,
    projects: localProjects.filter((item) => item.archivedAt == null),
  };
}
