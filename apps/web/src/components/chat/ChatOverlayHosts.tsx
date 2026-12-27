import type {
  DeviceServiceState,
  EnvironmentId,
  MessageId,
  OrchestrationV2ThreadProjection,
  RunId,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { rewindFileRestore } from "@t3tools/client-runtime/state/thread-repositories";
import { useAtomValue } from "@effect/atom-react";
import { T, Var } from "gt-react";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { composerDraftHasUserContent, useComposerDraftStore } from "~/composerDraftStore";
import { useRightPanelStore } from "~/rightPanelStore";
import { DeviceSetup } from "../device/DeviceSetup";
import { PullRequestThreadDialog } from "../PullRequestThreadDialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { WizardPopup } from "../ui/wizard";
import { findRevertCheckpoint } from "../../session-logic";
import { filesystemEnvironment } from "../../state/filesystem";
import { useEnvironmentQuery } from "../../state/query";
import { registerThreadOverlay } from "./threadOverlayRetention";
import { useComposerSendHeld, usePreparingComposerImages } from "./preparingComposerImages";
import { pendingDraftWork } from "./pendingDraftWork";

/**
 * Open state for overlays the chat view hosts. It lives in atoms rather than
 * ChatView state so opening or closing one renders only its host, not the
 * whole chat chrome. Each entry carries the thread it was opened for; a host
 * shows only its own thread's entry, and leaving that thread's route drops it.
 */
type ThreadOverlayAtom<T> = Atom.Writable<{ readonly threadKey: string; readonly value: T } | null>;

function makeThreadOverlayAtom<T>(label: string): ThreadOverlayAtom<T> {
  const atom = Atom.make<{ readonly threadKey: string; readonly value: T } | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`chat:${label}`),
  );
  registerThreadOverlay((threadKey) => {
    const entry = appAtomRegistry.get(atom);
    if (entry !== null && entry.threadKey !== threadKey) closeThreadOverlay(atom);
  });
  return atom;
}

function closeThreadOverlay<T>(atom: ThreadOverlayAtom<T>): void {
  appAtomRegistry.set(atom, null);
}

function useThreadOverlay<T>(atom: ThreadOverlayAtom<T>, threadKey: string | null): T | null {
  const entry = useAtomValue(atom);
  return threadKey !== null && entry?.threadKey === threadKey ? entry.value : null;
}

const pullRequestThreadDialogAtom = makeThreadOverlayAtom<{
  readonly initialReference: string | null;
  readonly key: number;
}>("pull-request-thread-dialog");

export function openPullRequestThreadDialog(threadKey: string, reference?: string): void {
  appAtomRegistry.set(pullRequestThreadDialogAtom, {
    threadKey,
    value: { initialReference: reference ?? null, key: Date.now() },
  });
}

export function PullRequestThreadDialogHost(props: {
  readonly threadKey: string | null;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly cwd: string | null;
  readonly onPrepared: (input: {
    branch: string;
    worktreePath: string | null;
    pullRequestUrl: string;
  }) => Promise<void> | void;
}) {
  const state = useThreadOverlay(pullRequestThreadDialogAtom, props.threadKey);
  if (state === null) return null;
  return (
    <PullRequestThreadDialog
      key={state.key}
      open
      environmentId={props.environmentId}
      threadId={props.threadId}
      cwd={props.cwd}
      initialReference={state.initialReference}
      onOpenChange={(open) => {
        if (!open) closeThreadOverlay(pullRequestThreadDialogAtom);
      }}
      onPrepared={props.onPrepared}
    />
  );
}

const deviceSetupDialogAtom = makeThreadOverlayAtom<true>("device-setup-dialog");

export function openDeviceSetupDialog(threadKey: string): void {
  appAtomRegistry.set(deviceSetupDialogAtom, { threadKey, value: true });
}

export function DeviceSetupDialogHost(props: {
  readonly threadKey: string | null;
  readonly threadRef: ScopedThreadRef | null;
  readonly state: DeviceServiceState;
}) {
  const open = useThreadOverlay(deviceSetupDialogAtom, props.threadKey) !== null;
  const { threadRef } = props;
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) closeThreadOverlay(deviceSetupDialogAtom);
      }}
    >
      <WizardPopup>
        {threadRef ? (
          <DeviceSetup
            environmentId={threadRef.environmentId}
            state={props.state}
            onComplete={() => {
              useRightPanelStore.getState().open(threadRef, "device");
              closeThreadOverlay(deviceSetupDialogAtom);
            }}
          />
        ) : null}
      </WizardPopup>
    </Dialog>
  );
}

const branchRestoreConfirmAtom = makeThreadOverlayAtom<true>("branch-restore-confirm");

export function openBranchRestoreConfirm(threadKey: string): void {
  appAtomRegistry.set(branchRestoreConfirmAtom, { threadKey, value: true });
}

export function BranchRestoreConfirmHost(props: {
  readonly threadKey: string | null;
  readonly threadBranch: string;
  readonly canWriteSourceControl: boolean;
  readonly onConfirm: () => void;
}) {
  const open = useThreadOverlay(branchRestoreConfirmAtom, props.threadKey) !== null;
  return (
    <AlertDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) closeThreadOverlay(branchRestoreConfirmAtom);
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            <T>
              Switch to{" "}
              <code className="font-medium">
                <Var>{props.threadBranch}</Var>
              </code>
              ?
            </T>
          </AlertDialogTitle>
          <AlertDialogDescription>
            <T>
              You have uncommitted changes. They'll carry over to the other branch, or block the
              switch if they conflict.
            </T>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button
            variant="default"
            disabled={!props.canWriteSourceControl}
            onClick={() => {
              closeThreadOverlay(branchRestoreConfirmAtom);
              props.onConfirm();
            }}
          >
            <T>Switch branch</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

export interface PendingEdit {
  readonly messageId: MessageId;
  readonly runId: RunId;
  readonly expectedLastRunId?: RunId;
}

export type EditMode = "fork" | "worktree" | "rollback";

const editFromHereAtom = makeThreadOverlayAtom<
  PendingEdit & { rollbackAvailable?: boolean; confirmRollback?: boolean }
>("edit-from-here");

export function openEditFromHere(
  threadKey: string,
  pending: PendingEdit,
  checkRollback: (lastRunId: RunId) => Promise<boolean>,
): void {
  const entry = { threadKey, value: pending };
  appAtomRegistry.set(editFromHereAtom, entry);
  if (!pending.expectedLastRunId) return;
  void checkRollback(pending.expectedLastRunId).then((available) => {
    if (available && appAtomRegistry.get(editFromHereAtom) === entry) {
      appAtomRegistry.set(editFromHereAtom, {
        threadKey,
        value: { ...pending, rollbackAvailable: true },
      });
    }
  });
}

export function EditFromHereConfirmHost(props: {
  readonly threadKey: string;
  readonly threadRef: ScopedThreadRef;
  readonly rollbackBlocked: boolean;
  readonly editableRuns: ReadonlyMap<MessageId, PendingEdit> | undefined;
  readonly canCreateWorktree: boolean;
  readonly onConfirm: (pending: PendingEdit, mode: EditMode) => void;
}) {
  const pending = useThreadOverlay(editFromHereAtom, props.threadKey);
  const current = pending && props.editableRuns?.get(pending.messageId);
  const allowed = pending !== null && current?.runId === pending.runId;
  const hasDraft = useComposerDraftStore((store) => {
    if (!pending) return false;
    const draft = store.getComposerDraft(props.threadRef);
    return Boolean(draft?.prompt) || composerDraftHasUserContent(draft);
  });
  const held = useComposerSendHeld(props.threadKey);
  const preparing = usePreparingComposerImages(props.threadKey);
  const blocked =
    hasDraft ||
    props.rollbackBlocked ||
    held ||
    preparing.length > 0 ||
    pendingDraftWork.has(props.threadKey);
  const canRollback =
    allowed &&
    pending.rollbackAvailable === true &&
    pending.expectedLastRunId !== undefined &&
    current.expectedLastRunId === pending.expectedLastRunId &&
    !blocked;
  const confirm = (mode: EditMode) => {
    if (
      !allowed ||
      appAtomRegistry.get(editFromHereAtom)?.value !== pending ||
      (mode === "worktree" && !props.canCreateWorktree)
    )
      return;
    if (mode === "rollback") {
      if (!canRollback) return;
      if (!pending.confirmRollback) {
        appAtomRegistry.set(editFromHereAtom, {
          threadKey: props.threadKey,
          value: { ...pending, confirmRollback: true },
        });
        return;
      }
    }
    closeThreadOverlay(editFromHereAtom);
    props.onConfirm(pending, mode);
  };
  return (
    <AlertDialog
      open={pending !== null}
      onOpenChange={(open) => {
        if (!open) closeThreadOverlay(editFromHereAtom);
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {pending?.confirmRollback ? <T>Rewind this thread?</T> : <T>Edit from here?</T>}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {pending?.confirmRollback ? (
              <T>
                This removes the selected message and all later history from this thread. Files stay
                unchanged. The message and attachments will return to the composer without sending.
              </T>
            ) : (
              <T>
                Start a new thread with the history before this message. Your message and
                attachments will be ready to edit without sending. The original thread and files
                stay unchanged.
              </T>
            )}
          </AlertDialogDescription>
          {pending?.rollbackAvailable && !pending.confirmRollback && (
            <div>
              <Button
                variant="destructive-outline"
                disabled={!canRollback}
                onClick={() => confirm("rollback")}
              >
                <T>Rewind this thread</T>
              </Button>
            </div>
          )}
          {pending?.rollbackAvailable && !canRollback && (
            <p className="text-sm text-muted-foreground">
              {blocked ? (
                <T>Clear your draft and pending messages before rewinding.</T>
              ) : (
                <T>The thread changed. Reopen this message to try again.</T>
              )}
            </p>
          )}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          {pending?.confirmRollback ? (
            <Button
              variant="destructive"
              disabled={!canRollback}
              onClick={() => confirm("rollback")}
            >
              <T>Remove history and edit</T>
            </Button>
          ) : (
            <>
              {props.canCreateWorktree && (
                <Button variant="outline" disabled={!allowed} onClick={() => confirm("worktree")}>
                  <T>New worktree</T>
                </Button>
              )}
              <AlertDialogAction disabled={!allowed} onClick={() => confirm("fork")}>
                <T>Edit in new thread</T>
              </AlertDialogAction>
            </>
          )}
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

interface PendingRevert {
  readonly turnCount: number;
  readonly messageId: MessageId;
}

const revertConfirmAtom = makeThreadOverlayAtom<PendingRevert>("revert-confirm");

export function closeThreadHistoryDialogs(threadKey: string) {
  if (appAtomRegistry.get(editFromHereAtom)?.threadKey === threadKey)
    closeThreadOverlay(editFromHereAtom);
  if (appAtomRegistry.get(revertConfirmAtom)?.threadKey === threadKey)
    closeThreadOverlay(revertConfirmAtom);
}

export function openRevertConfirm(threadKey: string, pending: PendingRevert): void {
  appAtomRegistry.set(revertConfirmAtom, { threadKey, value: pending });
}

export function RevertConfirmHost(props: {
  readonly threadKey: string;
  readonly environmentId: EnvironmentId;
  /** The thread's worktree, which may be a task folder. */
  readonly taskFolderPath: string | null;
  readonly projection: Pick<
    OrchestrationV2ThreadProjection,
    "checkpoints" | "checkpointScopes"
  > | null;
  readonly worktreePath: string | null;
  readonly onConfirm: (turnCount: number, messageId: MessageId, restoreFiles: boolean) => void;
}) {
  const pending = useThreadOverlay(revertConfirmAtom, props.threadKey);
  const checkpoint =
    pending === null ? undefined : findRevertCheckpoint(props.projection, pending.turnCount);
  // Only a missing snapshot depends on the task folder: its repositories may still restore.
  const taskFolderQuery = useEnvironmentQuery(
    checkpoint?.status === "missing" && props.taskFolderPath !== null
      ? filesystemEnvironment.taskFolder({
          environmentId: props.environmentId,
          input: { worktreePath: props.taskFolderPath },
        })
      : null,
  );
  const fileRestore =
    // The server refuses file restore outside an isolated worktree.
    props.projection === null || props.worktreePath === null
      ? null
      : rewindFileRestore({
          projection: props.projection,
          checkpoint,
          taskFolder: taskFolderQuery.data?.taskFolder,
        });
  const confirm = (restoreFiles: boolean) => {
    if (pending === null || (restoreFiles && fileRestore === null)) return;
    closeThreadOverlay(revertConfirmAtom);
    props.onConfirm(pending.turnCount, pending.messageId, restoreFiles);
  };
  return (
    <AlertDialog
      open={pending !== null}
      onOpenChange={(open) => {
        if (!open) closeThreadOverlay(revertConfirmAtom);
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            <T>Edit from here?</T>
          </AlertDialogTitle>
          <AlertDialogDescription>
            {fileRestore === "repositories" ? (
              <T>
                Rewind chat to before this message. Your prompt and attachments return to the
                composer. “Revert repositories too” also undoes your own edits in this thread’s
                repository worktrees. Files in the project folder itself stay as they are.
              </T>
            ) : (
              <T>
                Rewind chat to before this message. Your prompt and attachments return to the
                composer. “Revert files too” also undoes your own edits.
              </T>
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button
            variant="destructive-outline"
            disabled={fileRestore === null}
            onClick={() => confirm(true)}
          >
            {fileRestore === "repositories" ? (
              <T>Revert repositories too</T>
            ) : (
              <T>Revert files too</T>
            )}
          </Button>
          <Button onClick={() => confirm(false)}>
            <T>Revert and keep changes</T>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
