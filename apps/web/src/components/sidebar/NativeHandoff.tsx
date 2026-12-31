import { APP_BASE_NAME } from "~/branding";
import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AgentSessionReleaseNativeResult,
  AgentSessionReclaimNativeResult,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";

import { m } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { releaseNative, reclaimNative } from "~/state/agentSessions";
import { readProject, readThreadShell } from "~/state/entities";
import { readEnvironment, readEnvironmentProviders } from "~/state/environments";
import { environmentServerConfigsAtom } from "~/state/server";
import {
  environmentThreadDetails,
  readNativeHandoff,
  refreshThreadDetail,
  setNativeTransfer,
} from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { CodexSessionDetails } from "./ThreadExport";
import { codexCopyRunId, idleCodexThread } from "./threadExport.logic";

const validNativeId = Schema.is(AgentSessionReleaseNativeResult.fields.nativeId);
const validHandoffId = Schema.is(AgentSessionReleaseNativeResult.fields.handoffId);
const validRelease = Schema.is(AgentSessionReleaseNativeResult);
const validReclaim = Schema.is(AgentSessionReclaimNativeResult);

function handoffError(error: unknown) {
  return typeof error === "string" ? error : errorDisplayMessage(error, m);
}

function releaseTarget(ref: ScopedThreadRef) {
  const { environmentId } = ref;
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
  if (
    config?.environment.capabilities.nativeSessionHandoff !== true ||
    !appAtomRegistry.get(releaseNative.permissionAtom(environmentId))
  )
    return null;
  const env = readEnvironment(environmentId);
  if (env?.connection.phase !== "connected") return null;
  const thread = readThreadShell(ref);
  if (
    !thread ||
    thread.providerInstanceId !== "codex" ||
    thread.lineage.sideChat ||
    thread.lineage.relationshipToParent === "subagent" ||
    thread.delegatedFrom ||
    !thread.latestRun ||
    !validNativeId(thread.activeProviderThreadId) ||
    !idleCodexThread(thread) ||
    readNativeHandoff(ref)
  )
    return null;
  const project = readProject(scopeProjectRef(environmentId, thread.projectId));
  if (!project || project.archivedAt) return null;
  const providers = readEnvironmentProviders(environmentId) ?? config.providers;
  if (
    !providers.some(
      (provider) =>
        provider.instanceId === "codex" && provider.driver === "codex" && provider.enabled,
    )
  )
    return null;
  const projection = appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(ref))?.projection;
  if (
    projection?.thread.activeProviderThreadId !== thread.activeProviderThreadId ||
    projection.thread.providerInstanceId !== "codex" ||
    projection.thread.archivedAt ||
    projection.runtimeRequests.some((request) => request.status === "pending")
  )
    return null;
  const expectedLastRunId = codexCopyRunId(thread, projection);
  if (!expectedLastRunId) return null;
  return {
    ref,
    expectedLastRunId,
    nativeId: thread.activeProviderThreadId,
    title: thread.title,
    environment: env.label || config.environment.label || environmentId,
  };
}

type ReleaseTarget = NonNullable<ReturnType<typeof releaseTarget>>;

export function useNativeHandoffMenu() {
  const [target, setTarget] = useState<ReleaseTarget | null>(null);
  return {
    action(ref: ScopedThreadRef) {
      const source = releaseTarget(ref);
      return source ? () => setTarget(source) : null;
    },
    dialog: target && <ReleaseDialog target={target} close={() => setTarget(null)} />,
  };
}

function ReleaseDialog({ target, close }: { target: ReleaseTarget; close: () => void }) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const [session, setSession] = useState<{ cwd: string; command: string } | null>(null);
  const release = useAtomCommand(releaseNative, { reportFailure: false });
  const confirm = async () => {
    const { ref, expectedLastRunId, nativeId } = target;
    if (busy || session) return;
    const live = releaseTarget(ref);
    if (live?.expectedLastRunId !== expectedLastRunId || live.nativeId !== nativeId) {
      close();
      toastManager.add({
        type: "error",
        title: gt("This thread can no longer be handed off to Codex."),
      });
      return;
    }
    setBusy(true);
    setNativeTransfer(ref, "releasing");
    const result = await release({
      environmentId: ref.environmentId,
      input: { threadId: ref.threadId, expectedLastRunId },
    });
    setBusy(false);
    if (
      result._tag === "Failure" ||
      !validRelease(result.value) ||
      result.value.nativeId !== nativeId
    ) {
      setNativeTransfer(ref, null);
      refreshThreadDetail(ref);
      close();
      toastManager.add({
        type: "error",
        title: gt("Could not verify the handoff to Codex."),
        description:
          result._tag === "Failure" ? handoffError(squashAtomCommandFailure(result)) : null,
      });
      return;
    }
    const { handoffId, cwd } = result.value;
    const current = readNativeHandoff(ref);
    setNativeTransfer(ref, current?.id != null ? null : { handoffId });
    if (current?.conflicting || (current?.id != null && current.id !== handoffId)) {
      close();
      toastManager.add({ type: "error", title: gt("Could not verify the handoff to Codex.") });
      return;
    }
    setSession({ cwd, command: `codex resume ${nativeId}` });
  };
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{gt("Continue in Codex")}</AlertDialogTitle>
          <AlertDialogDescription>
            {session
              ? gt("Run this command in the environment and working directory shown below.")
              : gt(
                  "Continue the original session in Codex. {appName} keeps your draft and makes this thread read-only until you sync it back.",
                  { appName: APP_BASE_NAME },
                )}
          </AlertDialogDescription>
          <CodexSessionDetails target={target} session={session} />
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose disabled={busy} render={<Button variant="outline" />}>
            {session ? gt("Close") : gt("Cancel")}
          </AlertDialogClose>
          {!session && (
            <Button disabled={busy} onClick={() => void confirm()}>
              {gt("Continue in Codex")}
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

export function NativeHandoffBar({
  threadRef,
  handoff,
  supported,
}: {
  threadRef: ScopedThreadRef;
  handoff: NonNullable<ReturnType<typeof readNativeHandoff>>;
  supported: boolean;
}) {
  const gt = useGT();
  const { environmentId, threadId } = threadRef;
  const permitted = useAtomValue(reclaimNative.permissionAtom(environmentId));
  const reclaim = useAtomCommand(reclaimNative, { reportFailure: false });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drop the local release receipt once a server projection owns the lock
  useEffect(() => {
    if (handoff.acknowledged && readNativeHandoff(threadRef)?.acknowledged)
      setNativeTransfer(threadRef, null);
  }, [handoff.acknowledged, threadRef]);
  const sync = async () => {
    const handoffId = handoff.id;
    const live = readNativeHandoff(threadRef);
    if (
      !validHandoffId(handoffId) ||
      !live ||
      live.id !== handoffId ||
      live.busy ||
      live.conflicting ||
      !appAtomRegistry.get(reclaimNative.permissionAtom(environmentId)) ||
      appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
        .nativeSessionHandoff !== true ||
      readEnvironment(environmentId)?.connection.phase !== "connected"
    )
      return;
    setNativeTransfer(threadRef, "reclaiming");
    const result = await reclaim({ environmentId, input: { threadId, handoffId } });
    if (result._tag === "Failure" || !validReclaim(result.value)) {
      setNativeTransfer(threadRef, readNativeHandoff(threadRef)?.id != null ? null : { handoffId });
      const error = result._tag === "Failure" ? squashAtomCommandFailure(result) : null;
      toastManager.add({
        type: "error",
        title: gt("Sync failed. This thread is still read-only."),
        description: handoffError(error),
      });
      return;
    }
    refreshThreadDetail(threadRef);
    setNativeTransfer(threadRef, null);
    toastManager.add({
      type: "success",
      title: gt("Synced with Codex"),
      description: gt("Turns added ({count})", { count: result.value.addedTurns }),
    });
  };
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
      <div className="min-w-0 flex-1 basis-56 text-sm">
        <p className="font-medium">{gt("This thread is read-only while you work in Codex.")}</p>
        {permitted && supported && (
          <p className="mt-1 text-xs text-muted-foreground">
            {gt("Close the session in Codex before syncing. Your draft will stay in {appName}.", {
              appName: APP_BASE_NAME,
            })}
          </p>
        )}
      </div>
      {permitted && supported && (
        <Button
          disabled={handoff.busy || handoff.conflicting || !validHandoffId(handoff.id)}
          onClick={() => void sync()}
        >
          {gt("Sync and return to {appName}", { appName: APP_BASE_NAME })}
        </Button>
      )}
    </div>
  );
}
