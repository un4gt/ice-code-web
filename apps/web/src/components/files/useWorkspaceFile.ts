import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, WorkspaceFilePreview, WorkspaceFileScope } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";
import { useContext } from "react";

import { projectEnvironment } from "~/state/projects";
import { revisionedQuery } from "~/state/revisionedQuery";
import {
  editableText,
  fileTextForSave,
  isWritablePreview,
  validFileText,
} from "./workspaceFileText";

type WritableFile = WorkspaceFilePreview & { text: string; revision: string };

interface FileEdit {
  base: WritableFile;
  contents: string;
  saving: boolean;
  error: string | null;
  // A save reply supersedes the old cached preview until the next read arrives.
  superseded?: WorkspaceFilePreview;
  release?: () => void;
}

const edits = Atom.family((_key: string) => Atom.make<FileEdit | null>(null));
const emptyPreview = Atom.make(AsyncResult.initial<WorkspaceFilePreview>());

function preventDraftLoss(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = true;
}

export function useWorkspaceFile({
  environmentId,
  workspace,
  cwd,
  path,
  mutationId,
  onPendingChange,
}: {
  environmentId: EnvironmentId;
  workspace: WorkspaceFileScope | undefined;
  cwd: string;
  path: string | null;
  mutationId: string | null;
  onPendingChange: (path: string, pending: boolean) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const registry = useContext(RegistryContext);
  const input = workspace && path ? { ...workspace, path } : null;
  const query = input ? projectEnvironment.previewFile({ environmentId, input }) : emptyPreview;
  const result = useAtomValue(revisionedQuery(query, mutationId));
  const preview = AsyncResult.getOrElse(result, () => null);
  const canSave = useAtomValue(
    projectEnvironment.saveFile.permissionAtom(workspace ? environmentId : null),
  );
  const editAtom = edits(
    JSON.stringify([environmentId, workspace?.projectId, workspace?.threadId, cwd, path]),
  );
  const edit = useAtomValue(editAtom);
  const pending = Boolean(edit?.release);
  const disk = edit && edit.superseded === preview ? edit.base : preview;
  const base = pending && edit ? edit.base : disk;
  const text = base?.text;
  const source = text == null ? null : editableText(text);
  const contents = pending && edit ? edit.contents : source;
  const writable = canSave && isWritablePreview(disk) && result._tag !== "Failure";
  const conflict = pending && edit && disk && edit.base.revision !== disk.revision;
  const refresh = () => registry.refresh(query);

  const keepDraft = () => {
    const unmount = registry.mount(editAtom);
    const controller = new AbortController();
    window.addEventListener("beforeunload", (event) => preventDraftLoss(event), {
      signal: controller.signal,
    });
    return () => {
      controller.abort();
      unmount();
    };
  };
  const change = (next: string) => {
    if (!input || !writable || !isWritablePreview(base)) return;
    const current = registry.get(editAtom);
    if (!current?.saving && next === source) {
      current?.release?.();
      registry.set(
        editAtom,
        current?.superseded === preview
          ? { base, contents: next, saving: false, error: null, superseded: preview }
          : null,
      );
      onPendingChange(input.path, false);
      return;
    }
    registry.set(editAtom, {
      base,
      contents: next,
      saving: current?.saving ?? false,
      error: current?.error ?? null,
      ...(current?.superseded ? { superseded: current.superseded } : {}),
      release: current?.release ?? keepDraft(),
    });
    if (!current?.release) onPendingChange(input.path, true);
  };
  const save = async () => {
    const current = registry.get(editAtom);
    if (!input || !writable || !current?.release || current.saving || conflict) return;
    const text = fileTextForSave(current.base.text, current.contents);
    if (!validFileText(text)) {
      registry.set(editAtom, {
        ...current,
        error: gt("Save requires valid UTF-8 text up to 1 MiB without NUL characters."),
      });
      return;
    }
    registry.set(editAtom, { ...current, saving: true, error: null });
    const answer = await runAtomCommand(
      registry,
      projectEnvironment.saveFile,
      {
        environmentId,
        input: { ...input, expectedRevision: current.base.revision, text },
      },
      { reportFailure: false, reportDefect: false },
    );
    const latest = registry.get(editAtom);
    if (!latest) return;
    if (answer._tag === "Failure") {
      const cause = Cause.squash(answer.cause);
      registry.set(editAtom, {
        ...latest,
        saving: false,
        error:
          thrownErrorMessage(cause, messages) ?? gt("Could not save file. Your edits are kept."),
      });
    } else {
      const saved = {
        revision: answer.value.revision,
        text,
        byteLen: new TextEncoder().encode(text).length,
        truncated: false,
      };
      const changed = current.contents !== latest.contents;
      const superseded = AsyncResult.getOrElse(registry.get(query), () => null);
      registry.set(editAtom, {
        base: saved,
        contents: latest.contents,
        saving: false,
        error: null,
        ...(superseded ? { superseded } : {}),
        ...(changed ? { release: current.release } : {}),
      });
      if (!changed) {
        current.release();
        onPendingChange(input.path, false);
      }
    }
    refresh();
  };
  const discard = () => {
    const current = registry.get(editAtom);
    if (
      !input ||
      !current?.release ||
      current.saving ||
      !window.confirm(gt("Discard your unsaved edits and reload the file?"))
    )
      return;
    registry.set(editAtom, null);
    current.release();
    onPendingChange(input.path, false);
    refresh();
  };
  const error =
    result._tag === "Failure"
      ? (thrownErrorMessage(Cause.squash(result.cause), messages) ?? gt("Workspace query failed."))
      : preview?.text === null
        ? gt("The file is binary and cannot be displayed as text.")
        : null;
  return {
    data:
      base && contents !== null
        ? { contents, byteLength: base.byteLen, truncated: base.truncated }
        : null,
    isFile: preview !== null,
    isNotFile: false,
    readError: null,
    error,
    refresh,
    change,
    save,
    discard,
    pending,
    writable,
    canSaveFiles: canSave,
    saving: Boolean(edit?.saving),
    canSave: writable && pending && !edit?.saving && !conflict,
    saveError: conflict
      ? gt("File changed on disk. Copy your edits before reloading.")
      : (edit?.error ?? (pending ? error : null)),
  };
}
