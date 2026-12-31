import { APP_BASE_NAME } from "~/branding";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationReadScope, type ScopedThreadRef, type RunId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { downloadPlanAsTextFile as downloadMarkdownFile } from "~/proposedPlan";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readThreadShell } from "~/state/entities";
import { readEnvironment, readEnvironmentProviders } from "~/state/environments";
import { orchestrationEnvironment } from "~/state/orchestration";
import { environmentServerConfigsAtom } from "~/state/server";
import { readEnvironmentScope } from "~/state/session";
import { environmentThreadDetails, readNativeHandoff } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { CommandBlock } from "../CommandBlock";
import {
  AlertDialog,
  AlertDialogPopup,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogClose,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import {
  codexCopyRunId,
  isBuiltinSessionProvider,
  idleCodexThread,
  validCodexCopy,
} from "./threadExport.logic";

export function readThreadExports(ref: ScopedThreadRef) {
  const { environmentId } = ref;
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
  if (
    config?.environment.capabilities.threadExport !== true ||
    !readEnvironmentScope(environmentId, AuthOrchestrationReadScope)
  )
    return null;
  const thread = readThreadShell(ref);
  if (!thread || thread.lineage.sideChat || thread.lineage.relationshipToParent === "subagent")
    return null;
  const providers = readEnvironmentProviders(environmentId) ?? config.providers;
  const provider = providers.find((p) => p.instanceId === thread.providerInstanceId);
  if (!provider || !isBuiltinSessionProvider(provider.instanceId, provider.driver)) return null;
  const canCopy =
    provider.instanceId === "codex" &&
    provider.enabled &&
    appAtomRegistry.get(orchestrationEnvironment.exportCodexCopy.permissionAtom(environmentId)) &&
    idleCodexThread(thread) &&
    !readNativeHandoff(ref);
  const expectedLastRunId = canCopy
    ? codexCopyRunId(
        thread,
        appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(ref))?.projection,
      )
    : null;
  return {
    title: thread.title,
    expectedLastRunId,
    environment: readEnvironment(environmentId)?.label || config.environment.label || environmentId,
  };
}

type CopyTarget = {
  readonly ref: ScopedThreadRef;
  readonly title: string;
  readonly environment: string;
  readonly expectedLastRunId: RunId;
};

export function useThreadExport() {
  const gt = useGT();
  const [target, setTarget] = useState<CopyTarget | null>(null);
  const fetchMarkdown = useAtomCommand(orchestrationEnvironment.exportMarkdown, {
    reportFailure: false,
  });
  const download = async (ref: ScopedThreadRef) => {
    const source = readThreadExports(ref);
    if (!source) {
      toastManager.add({
        type: "error",
        title: gt("Export is no longer available for this thread."),
      });
      return;
    }
    const result = await fetchMarkdown({
      environmentId: ref.environmentId,
      input: { threadId: ref.threadId },
    });
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      const status =
        typeof error === "object" && error !== null && "status" in error ? error.status : null;
      let title = gt("Could not export Markdown.");
      if (status === 409) title = gt("There are no finished messages to export.");
      if (status === 422) title = gt("This provider is unavailable for export.");
      if (status === 403) title = gt("You do not have permission to read this thread.");
      toastManager.add({ type: "error", title });
      return;
    }
    const name = Array.from(source.title.replace(/[\\/:*?"<>|\p{Cc}\p{Bidi_Control}]/gu, ""))
      .slice(0, 56)
      .join("")
      .trim()
      .replace(/\.+$/u, "");
    downloadMarkdownFile(
      name ? `${APP_BASE_NAME} - ${name}.md` : `${APP_BASE_NAME}.md`,
      result.value,
    );
  };
  return {
    download,
    confirmCopy: setTarget,
    dialog: target ? <CodexCopyDialog target={target} close={() => setTarget(null)} /> : null,
  };
}

export function CodexSessionDetails({
  target,
  session,
}: {
  readonly target: Pick<CopyTarget, "environment" | "title">;
  readonly session: { cwd: string; command: string } | null;
}) {
  const gt = useGT();
  return (
    <>
      <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
        <dt className="text-muted-foreground">{gt("Environment")}</dt>
        <dd className="wrap-anywhere select-text">{target.environment}</dd>
        <dt className="text-muted-foreground">
          {session ? gt("Working directory") : gt("Thread")}
        </dt>
        <dd className="wrap-anywhere select-text">{session ? session.cwd : target.title}</dd>
      </dl>
      {session && <CommandBlock command={session.command} />}
    </>
  );
}

function CodexCopyDialog({
  target,
  close,
}: {
  readonly target: CopyTarget;
  readonly close: () => void;
}) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const [copy, setCopy] = useState<{ cwd: string; command: string } | null>(null);
  const createCopy = useAtomCommand(orchestrationEnvironment.exportCodexCopy, {
    reportFailure: false,
  });
  const confirm = async () => {
    if (busy || copy) return;
    const { ref, expectedLastRunId } = target;
    if (readThreadExports(ref)?.expectedLastRunId !== expectedLastRunId) {
      close();
      toastManager.add({
        type: "error",
        title: gt("Export is no longer available for this thread."),
      });
      return;
    }
    setBusy(true);
    const result = await createCopy({
      environmentId: ref.environmentId,
      input: { threadId: ref.threadId, expectedLastRunId },
    });
    setBusy(false);
    if (result._tag === "Failure" || !validCodexCopy(result.value)) {
      close();
      toastManager.add({
        type: "error",
        title: gt("Could not verify the Codex copy. You can still export Markdown."),
      });
      return;
    }
    setCopy({ cwd: result.value.cwd, command: `codex resume ${result.value.nativeId}` });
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
          <AlertDialogTitle>
            {copy ? gt("Codex copy created") : gt("Export as Codex copy")}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {copy
              ? gt("Run this command in the environment and working directory shown below.")
              : gt(
                  "Only the current verifiable segment of native Codex history will be copied. The original thread will stay unchanged.",
                )}
          </AlertDialogDescription>
          <CodexSessionDetails target={target} session={copy} />
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose disabled={busy} render={<Button variant="outline" />}>
            {copy ? gt("Close") : gt("Cancel")}
          </AlertDialogClose>
          {!copy && (
            <Button disabled={busy} onClick={() => void confirm()}>
              {busy ? gt("Creating copy…") : gt("Create copy")}
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
