import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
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
  saveFailure?: string | null;
  comparedRevision?: string | null;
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
  const comparable = conflict && isWritablePreview(disk) && result._tag === "Success" ? disk : null;
  const compared = comparable && edit?.comparedRevision === comparable.revision ? comparable : null;
  const refresh = () => registry.refresh(query);
  const readDisk = () =>
    executeAtomQuery(registry, query, {
      refresh: true,
      reportFailure: false,
      reportDefect: false,
    });
  const toggleComparison = () => {
    const current = registry.get(editAtom);
    if (!current?.release || !comparable || current.saving) return;
    registry.set(editAtom, {
      ...current,
      error: null,
      comparedRevision: compared ? null : comparable.revision,
    });
  };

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
      saveFailure: current?.saveFailure ?? null,
      comparedRevision: current?.comparedRevision ?? null,
      ...(current?.superseded ? { superseded: current.superseded } : {}),
      release: current?.release ?? keepDraft(),
    });
    if (!current?.release) onPendingChange(input.path, true);
  };
  const save = async (replacement?: WritableFile) => {
    const current = registry.get(editAtom);
    if (!input || !writable || !current?.release || current.saving) return;
    if (replacement) {
      if (
        replacement.revision !== current.comparedRevision ||
        !window.confirm(gt("Replace the disk version with your draft?"))
      )
        return;
    } else if (conflict) return;
    const text = fileTextForSave(current.base.text, current.contents);
    if (!validFileText(text)) {
      registry.set(editAtom, {
        ...current,
        error: gt("Save requires valid UTF-8 text up to 1 MiB without NUL characters."),
      });
      return;
    }
    registry.set(editAtom, { ...current, saving: true, error: null, saveFailure: null });
    if (replacement) {
      const checked = await readDisk();
      const latest = registry.get(editAtom);
      if (!latest || latest.release !== current.release) return;
      if (
        checked._tag !== "Success" ||
        !isWritablePreview(checked.value) ||
        checked.value.revision !== replacement.revision ||
        latest.contents !== current.contents
      ) {
        registry.set(editAtom, {
          ...latest,
          saving: false,
          comparedRevision: null,
          error: gt("Review the latest version before saving. Your draft is kept."),
        });
        return;
      }
    }
    const answer = await runAtomCommand(
      registry,
      projectEnvironment.saveFile,
      {
        environmentId,
        input: { ...input, expectedRevision: replacement?.revision ?? current.base.revision, text },
      },
      { reportFailure: false, reportDefect: false },
    );
    const latest = registry.get(editAtom);
    if (!latest || latest.release !== current.release) return;
    if (answer._tag === "Failure") {
      const cause = Cause.squash(answer.cause);
      registry.set(editAtom, {
        ...latest,
        saving: false,
        comparedRevision: null,
        saveFailure:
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
  const discard = async () => {
    const current = registry.get(editAtom);
    if (
      !input ||
      !current?.release ||
      current.saving ||
      !window.confirm(gt("Discard your unsaved edits and reload the file?"))
    )
      return;
    registry.set(editAtom, { ...current, saving: true });
    const checked = await readDisk();
    const latest = registry.get(editAtom);
    if (!latest || latest.release !== current.release) return;
    if (
      checked._tag !== "Success" ||
      checked.value.text === null ||
      checked.value.truncated ||
      latest.contents !== current.contents
    ) {
      registry.set(editAtom, {
        ...latest,
        saving: false,
        error: gt("Could not reload file. Your draft is kept."),
      });
      return;
    }
    registry.set(editAtom, null);
    current.release();
    onPendingChange(input.path, false);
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
    save: () => save(),
    conflict: Boolean(conflict),
    canCompare: Boolean(comparable),
    comparisonText: compared ? editableText(compared.text) : null,
    toggleComparison,
    replace: () => (compared && writable ? save(compared) : undefined),
    getDraftText: () => (pending && edit ? fileTextForSave(edit.base.text, edit.contents) : null),
    discard,
    pending,
    writable,
    canSaveFiles: canSave,
    saving: Boolean(edit?.saving),
    canSave: writable && pending && !edit?.saving && !conflict,
    saveError:
      edit?.error ??
      (conflict
        ? gt("File changed on disk. Your draft is kept.")
        : (edit?.saveFailure ?? (pending ? error : null))),
  };
}
