import { useRouter } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { AgentSessionMigrationProbe, type AgentSessionImportResult } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";
import { useStableCallback } from "~/hooks/useStableCallback";
import { m } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  preflightSessionMigration,
  prepareSessionMigration,
  sessionMigrationReady,
} from "~/state/agentSessions";
import { readThreadShell } from "~/state/entities";
import { readEnvironment } from "~/state/environments";
import { orchestrationEnvironment } from "~/state/orchestration";
import { liveShellEnvironmentIdsAtom } from "~/state/shell";
import { environmentThreadShells } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { toastManager } from "../ui/toast";
import {
  canStillMigrate,
  sameProbe,
  sameTarget,
  migrationTemporarilyUnavailable,
} from "./sessionTargets";
import {
  dropAutoOpen,
  removeMigration,
  stillPending,
  useMigrationIntents,
  type MigrationIntent,
} from "./sessionMigrationQueue";

const isProbe = Schema.is(AgentSessionMigrationProbe);
function connected({ probe, target }: MigrationIntent) {
  const live = appAtomRegistry.get(liveShellEnvironmentIdsAtom);
  return (
    navigator.onLine !== false &&
    [probe.environmentId, target.environmentId].every(
      (id) => live.has(id) && readEnvironment(id)?.connection.phase === "connected",
    )
  );
}

function transient(error: unknown) {
  if (!error || typeof error !== "object") return false;
  if (!("_tag" in error)) return false;
  switch (error._tag) {
    case "RpcClientError":
    case "ConnectionTransientError":
    case "RemoteEnvironmentAuthFetchError":
    case "RemoteEnvironmentAuthTimeoutError":
      return true;
    default:
      return false;
  }
}

type Outcome =
  | "waiting"
  | "checking"
  | "offline"
  | "cancelled"
  | { error: string }
  | { result: AgentSessionImportResult };

function PendingMigration({ intent: confirmed }: { intent: MigrationIntent }) {
  // Each confirmation has its own key. A storage update for another job must not restart this one.
  const [intent] = useState(confirmed);
  const gt = useGT();
  const router = useRouter();
  const preflight = useAtomCommand(preflightSessionMigration, { reportFailure: false });
  const ready = useAtomCommand(sessionMigrationReady, { reportFailure: false });
  const prepare = useAtomCommand(prepareSessionMigration, { reportFailure: false });
  const accept = useAtomCommand(orchestrationEnvironment.acceptMigration, { reportFailure: false });
  const attempt = useStableCallback(async (signal: AbortSignal): Promise<Outcome> => {
    const { probe, target } = intent;
    const changed = { error: gt("The session, project or access changed. Open the menu again.") };
    const check = (): Outcome | null => {
      if (signal.aborted || !stillPending(intent)) return "cancelled";
      if (!connected(intent)) return "offline";
      return canStillMigrate(probe, target, target.projectRoot) ? null : changed;
    };
    const failed = (
      failure: Extract<AtomCommandResult<unknown, unknown>, { _tag: "Failure" }>,
    ): Outcome => {
      const cause = squashAtomCommandFailure(failure);
      if (migrationTemporarilyUnavailable(cause)) return "checking";
      if (transient(cause)) return "offline";
      return { error: thrownErrorMessage(cause, m) || changed.error };
    };
    const blocked = check();
    if (blocked) return blocked;
    const destination = {
      environmentId: target.environmentId,
      input: { projectId: target.projectId, probe },
    };
    // An acknowledgement may have been lost after the destination committed the copy.
    const preview = await preflight(destination, { signal });
    const afterPreview = check();
    if (afterPreview) return afterPreview;
    if (preview._tag === "Failure") return failed(preview);
    const actual = preview.value.target;
    if (
      actual.environmentId !== target.environmentId ||
      actual.projectId !== target.projectId ||
      actual.projectRoot !== target.projectRoot ||
      actual.driver !== target.driver
    )
      return changed;
    if (preview.value.existing) {
      if (!sameTarget(actual, target)) dropAutoOpen(intent);
      return { result: preview.value.existing };
    }
    if (!sameTarget(actual, target)) return changed;
    const status = await ready(
      { environmentId: probe.environmentId, input: { probe } },
      { signal },
    );
    const afterReady = check();
    if (afterReady) return afterReady;
    if (status._tag === "Failure") return failed(status);
    if (!status.value.ready) return "waiting";
    const prepared = await prepare(
      {
        environmentId: probe.environmentId,
        input: {
          threadId: probe.threadId,
          expectedLastRunId: probe.lastRunId,
          includeMetadata: true,
        },
      },
      { signal },
    );
    const afterPrepare = check();
    if (afterPrepare) return afterPrepare;
    if (prepared._tag === "Failure") return failed(prepared);
    const migration = prepared.value;
    if (!isProbe(migration) || !sameProbe(probe, migration)) return changed;
    const accepted = await accept(
      {
        environmentId: target.environmentId,
        input: {
          projectId: target.projectId,
          migration,
          expectedTarget: target,
        },
      },
      { signal },
    );
    if (signal.aborted || !stillPending(intent)) return "cancelled";
    if (accepted._tag === "Failure") return check() ?? failed(accepted);
    if (check()) dropAutoOpen(intent);
    return { result: accepted.value };
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resume a durable user request on shell and connectivity events, abort on cancellation
  useEffect(() => {
    const { probe, target } = intent;
    const controller = new AbortController();
    const signal = controller.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let working = false;
    let wakeAfterAttempt = false;
    let failures = 0;
    let toast: ReturnType<typeof toastManager.add> | undefined;
    const progress = (title: string) => {
      const options = {
        title,
        description:
          (readThreadShell(probe)?.title || probe.threadId) +
          " → " +
          (readEnvironment(target.environmentId)?.label || target.environmentId) +
          " · " +
          target.projectRoot,
        timeout: 0,
        actionProps: { children: gt("Cancel migration"), onClick: () => removeMigration(intent) },
      };
      if (toast) toastManager.update(toast, options);
      else toast = toastManager.add(options);
    };
    const execute = async () => {
      if (signal.aborted || !stillPending(intent)) return;
      const outcome = await attempt(signal);
      if (signal.aborted || !stillPending(intent) || outcome === "cancelled") return;
      if (outcome === "offline" || outcome === "waiting" || outcome === "checking") {
        dropAutoOpen(intent);
        progress(
          outcome === "checking"
            ? gt("Checking the destination…")
            : outcome === "offline"
              ? gt("Migration will resume when connected")
              : gt("Waiting for this turn to finish"),
        );
        if (outcome === "waiting") failures = 0;
        const delay = outcome === "waiting" ? 30000 : Math.min(30000, 2000 * 2 ** failures++);
        timer = setTimeout(wake, delay);
        return;
      }
      if ("error" in outcome) {
        removeMigration(intent);
        toastManager.add({
          type: "error",
          title: gt("Review the migration again"),
          description: outcome.error,
        });
        return;
      }
      const { result } = outcome;
      const ref = scopeThreadRef(target.environmentId, result.threadId);
      const opened = removeMigration(intent, result);
      toastManager.add({
        type: "success",
        title: result.alreadyImported ? gt("A copy already exists") : gt("Migration complete"),
        description: gt(
          "The history view omits {count, plural, one {{count} turn} other {{count} turns}}.",
          { count: result.omitted },
        ),
        ...(!opened
          ? {
              actionProps: {
                children: gt("Open"),
                onClick: () =>
                  void router.navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(ref),
                  }),
              },
            }
          : {}),
      });
    };
    function wake() {
      if (signal.aborted) return;
      if (working) {
        wakeAfterAttempt = true;
        return;
      }
      clearTimeout(timer);
      working = true;
      const work = navigator.locks
        ? navigator.locks.request("ice-session-migration:" + intent.id, { signal }, execute)
        : execute();
      void work
        .catch(() => {
          if (signal.aborted || !stillPending(intent)) return;
          removeMigration(intent);
          toastManager.add({ type: "error", title: gt("Review the migration again") });
        })
        .finally(() => {
          working = false;
          if (wakeAfterAttempt) {
            wakeAfterAttempt = false;
            wake();
          }
        });
    }
    const unsubscribe = appAtomRegistry.subscribe(liveShellEnvironmentIdsAtom, wake);
    const unsubscribeSource = appAtomRegistry.subscribe(
      environmentThreadShells.quietThreadShellAtom(
        scopeThreadRef(probe.environmentId, probe.threadId),
      ),
      wake,
    );
    window.addEventListener("online", wake);
    progress(gt("Importing…"));
    wake();
    return () => {
      controller.abort();
      clearTimeout(timer);
      window.removeEventListener("online", wake);
      unsubscribe();
      unsubscribeSource();
      if (toast) toastManager.close(toast);
      dropAutoOpen(intent);
    };
  }, [intent, attempt, router, gt]);
  return null;
}

export function SessionMigrationCoordinator() {
  const intents = useMigrationIntents();
  return intents.map((intent) => <PendingMigration key={intent.id} intent={intent} />);
}
