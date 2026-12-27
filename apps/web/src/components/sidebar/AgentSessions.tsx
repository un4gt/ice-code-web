import { scopeThreadRef, scopedProjectKey } from "@t3tools/client-runtime/environment";
import { useRouter } from "@tanstack/react-router";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type {
  AgentSessionCandidate,
  AgentSessionScanResult,
  AgentSessionImportResult,
  AgentSessionMigrationPreview,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { m } from "~/i18n/messages";
import {
  agentSessionImport,
  agentSessionScan,
  preflightSessionMigration,
  sessionMigrationReady,
} from "~/state/agentSessions";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useEnvironmentSwitcher } from "./EnvironmentSwitcher";
import { pendingMigration, removeMigration, scheduleMigration } from "./sessionMigrationQueue";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  AlertDialog,
  AlertDialogPopup,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import {
  canStillMigrate,
  importTarget,
  migrationProjects,
  migrationSource,
  migrationLinks,
  migrationTemporarilyUnavailable,
  type MigrationSource,
  type SessionProject,
} from "./sessionTargets";

type SessionDialog =
  | {
      kind: "import";
      project: SessionProject;
      scan?: AgentSessionScanResult;
      candidate?: AgentSessionCandidate;
    }
  | {
      kind: "migration";
      source: MigrationSource;
      projects: readonly SessionProject[];
      destination?: SessionProject;
      preview?: AgentSessionMigrationPreview;
      error?: string;
    };

export function useAgentSessions(navigate: (ref: ScopedThreadRef) => Promise<void>) {
  const gt = useGT();
  const [dialog, setDialog] = useState<SessionDialog | null>(null);
  const [busy, setBusy] = useState(false);
  const pendingScan = useRef<AbortController | null>(null);
  const scanSessions = useAtomCommand(agentSessionScan, { reportFailure: false });
  const importSession = useAtomCommand(agentSessionImport, { reportFailure: false });
  const preflight = useAtomCommand(preflightSessionMigration, { reportFailure: false });
  const ready = useAtomCommand(sessionMigrationReady, { reportFailure: false });
  const router = useRouter();
  const switcher = useEnvironmentSwitcher();
  const currentScope = useStableCallback(() => switcher?.scope);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stop a pending remote scan or preflight when its menu host unmounts
  useEffect(() => () => pendingScan.current?.abort(), []);

  const close = () => {
    pendingScan.current?.abort();
    pendingScan.current = null;
    setDialog(null);
  };
  const fail = (failure?: Extract<AtomCommandResult<unknown, unknown>, { _tag: "Failure" }>) => {
    close();
    const title = gt("Could not open this session.");
    const details = failure
      ? thrownErrorMessage(squashAtomCommandFailure(failure), m)
      : gt("The session, project or access changed. Open the menu again.");
    toastManager.add({ type: "error", title, ...(details ? { description: details } : {}) });
  };
  const openImport = async (project: SessionProject) => {
    const { environmentId, projectId } = project.ref;
    if (importTarget(project.ref)?.root !== project.root) return fail();
    const controller = new AbortController();
    pendingScan.current?.abort();
    pendingScan.current = controller;
    setDialog({ kind: "import", project });
    const result = await scanSessions(
      { environmentId, input: { projectId } },
      { signal: controller.signal },
    );
    if (controller.signal.aborted) return;
    pendingScan.current = null;
    if (result._tag === "Failure") return fail(result);
    const current = importTarget(project.ref);
    if (!current || current.root !== project.root) return fail();
    const candidates = result.value.candidates.filter((candidate) =>
      current.instances.includes(candidate.instanceId),
    );
    setDialog({ kind: "import", project, scan: { ...result.value, candidates } });
  };
  const migrationAction = (ref: ScopedThreadRef) => {
    const source = migrationSource(ref);
    if (!source || pendingMigration(ref)) return null;
    const projects = migrationProjects(source.probe);
    if (!projects.length) return null;
    return () => setDialog({ kind: "migration", source, projects });
  };
  const relatedActions = (ref: ScopedThreadRef) => {
    const job = pendingMigration(ref);
    const links = migrationLinks(ref).map((link, index) => ({
      id: `migration-link:${index}` as const,
      label:
        (link.isSource ? gt("Open source thread") : gt("Open migrated copy")) +
        " · " +
        link.environment +
        " · " +
        link.title,
      run: () => {
        const valid = migrationLinks(ref).some(
          (other) =>
            other.ref.environmentId === link.ref.environmentId &&
            other.ref.threadId === link.ref.threadId &&
            other.isSource === link.isSource,
        );
        if (!valid) return fail();
        void navigate(link.ref).catch(() => fail());
      },
    }));
    return job
      ? [
          {
            id: "cancel-migration" as const,
            label: gt("Cancel migration"),
            run: () => {
              removeMigration(job);
            },
          },
          ...links,
        ]
      : links;
  };
  const selectDestination = async (destination: SessionProject) => {
    if (dialog?.kind !== "migration") return;
    const { source, projects } = dialog;
    const { probe } = source;
    const { environmentId, projectId } = destination.ref;
    if (!canStillMigrate(probe, destination.ref, destination.root)) return fail();
    const controller = new AbortController();
    pendingScan.current?.abort();
    pendingScan.current = controller;
    const selection = { kind: "migration" as const, source, projects, destination };
    setDialog(selection);
    const result = await preflight(
      { environmentId, input: { projectId, probe } },
      { signal: controller.signal },
    );
    if (controller.signal.aborted) return;
    if (result._tag === "Failure") {
      const cause = squashAtomCommandFailure(result);
      if (migrationTemporarilyUnavailable(cause)) {
        const retry = window.setTimeout(() => void selectDestination(destination), 2000);
        controller.signal.addEventListener("abort", () => window.clearTimeout(retry), {
          once: true,
        });
        return;
      }
      const detail = thrownErrorMessage(cause, m);
      setDialog({
        ...selection,
        error: gt("The target project or model is unavailable.") + (detail ? " " + detail : ""),
      });
      return;
    }
    const { target, existing } = result.value;
    if (
      target.environmentId !== environmentId ||
      target.projectId !== projectId ||
      target.projectRoot !== destination.root ||
      target.driver !== probe.driver ||
      (!existing && target.model.instanceId !== probe.model.instanceId) ||
      !canStillMigrate(probe, destination.ref, destination.root)
    )
      return fail();
    let running = false;
    if (!existing) {
      const status = await ready(
        { environmentId: probe.environmentId, input: { probe } },
        { signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      if (status._tag === "Failure") return fail(status);
      if (!canStillMigrate(probe, destination.ref, destination.root)) return fail();
      running = !status.value.ready;
    }
    pendingScan.current = null;
    setDialog({ ...selection, source: { ...source, running }, preview: result.value });
  };
  const openThread = (project: SessionProject, threadId: ScopedThreadRef["threadId"]) => {
    close();
    void navigate(scopeThreadRef(project.ref.environmentId, threadId)).catch(() => fail());
  };
  const selectCandidate = (candidate: AgentSessionCandidate) => {
    if (dialog?.kind !== "import" || busy) return;
    const current = importTarget(dialog.project.ref);
    if (
      !current ||
      current.root !== dialog.project.root ||
      !current.instances.includes(candidate.instanceId)
    )
      return fail();
    if (candidate.threadId) openThread(dialog.project, candidate.threadId);
    else setDialog({ ...dialog, candidate });
  };
  const finish = (project: SessionProject, result: AgentSessionImportResult) => {
    toastManager.add({
      type: "success",
      title: result.alreadyImported ? gt("Opened the existing thread") : gt("Session imported"),
      description: gt(
        "The history view omits {count, plural, one {{count} turn} other {{count} turns}}.",
        { count: result.omitted },
      ),
    });
    openThread(project, result.threadId);
  };
  const confirm = async () => {
    if (busy || !dialog) return;
    setBusy(true);
    try {
      if (dialog.kind === "import") {
        const { project, candidate } = dialog;
        const current = importTarget(project.ref);
        if (
          !candidate ||
          candidate.threadId ||
          !current ||
          current.root !== project.root ||
          !current.instances.includes(candidate.instanceId)
        )
          return fail();
        const { environmentId, projectId } = project.ref;
        const result = await importSession({
          environmentId,
          input: { projectId, candidateId: candidate.id },
        });
        if (result._tag === "Failure") return fail(result);
        finish(project, result.value);
        return;
      }
      const { source, destination, preview } = dialog;
      if (
        !preview ||
        !destination ||
        !canStillMigrate(source.probe, destination.ref, destination.root)
      )
        return fail();
      if (preview.existing) return finish(destination, preview.existing);
      const location = router.state.location;
      const scope = currentScope();
      const scheduled = scheduleMigration(
        source.probe,
        preview.target,
        source.running
          ? undefined
          : (result) => {
              if (router.state.location !== location || scope !== currentScope() || document.hidden)
                return false;
              void navigate(scopeThreadRef(destination.ref.environmentId, result.threadId)).catch(
                () => fail(),
              );
              return true;
            },
      );
      close();
      if (!scheduled)
        toastManager.add({ type: "error", title: gt("Could not save the migration request.") });
    } finally {
      setBusy(false);
    }
  };

  const selection = dialog?.kind === "migration" ? dialog.preview : dialog?.candidate;
  const project = dialog?.kind === "import" ? dialog.project : dialog?.destination;
  return {
    openImport,
    migrationAction,
    relatedActions,
    dialog: dialog && (
      <AlertDialog
        open
        onOpenChange={(open) => {
          if (!open && !busy) close();
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader
            className={dialog.kind === "migration" ? "overflow-y-auto" : undefined}
          >
            <AlertDialogTitle>
              {dialog.kind === "import"
                ? gt("Import external history")
                : gt("Migrate to another environment (Experimental)")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {dialog.kind === "migration"
                ? gt(
                    "Only saved, visible questions and answers are copied. The model in the new thread gets up to 64 KB of context. Files, attachments, native session links and drafts stay behind. The source is kept and nothing is sent automatically.",
                  )
                : dialog.candidate
                  ? gt(
                      "This thread will continue the original native session. Importing does not send a message.",
                    )
                  : gt("Choose a session to import or open its linked thread.")}
            </AlertDialogDescription>
            {dialog.kind === "migration" && (
              <div className="wrap-anywhere text-sm">
                {dialog.source.environment} · {dialog.source.title} ·{" "}
                {dialog.source.probe.model.instanceId} · {dialog.source.probe.model.model}
              </div>
            )}
            {project && (
              <div className="wrap-anywhere text-sm">
                {dialog.kind === "migration" ? "→ " : ""}
                {project.environment} · {project.title}
                <div className="text-xs text-muted-foreground">{project.root}</div>
              </div>
            )}
            {dialog.kind === "import" && dialog.candidate && (
              <CandidateInfo candidate={dialog.candidate} />
            )}
            {dialog.kind === "import" && !dialog.candidate && (
              <div className="max-h-[48dvh] overflow-y-auto text-sm">
                {!dialog.scan && <p role="status">{gt("Scanning for external sessions…")}</p>}
                {Array.from(new Set(dialog.scan?.warnings)).map((warning) => (
                  <p key={warning} className="wrap-anywhere py-1 text-warning">
                    {warning}
                  </p>
                ))}
                {dialog.scan?.candidates.length === 0 && (
                  <p>{gt("No supported sessions found for this project.")}</p>
                )}
                {dialog.scan?.candidates.map((candidate) => (
                  <button
                    type="button"
                    key={candidate.id}
                    className="flex w-full items-center gap-3 rounded-md p-2 text-left hover:bg-accent focus-visible:bg-accent"
                    onClick={() => selectCandidate(candidate)}
                  >
                    <CandidateInfo candidate={candidate} />
                    <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                      {candidate.threadId ? gt("Open") : gt("Import")}
                    </span>
                  </button>
                ))}
              </div>
            )}
            {dialog.kind === "migration" && !dialog.destination && (
              <div className="max-h-[42dvh] overflow-y-auto text-sm">
                {dialog.projects.map((target) => (
                  <button
                    type="button"
                    key={scopedProjectKey(target.ref)}
                    className="block w-full rounded-md p-2 text-left wrap-anywhere hover:bg-accent focus-visible:bg-accent"
                    onClick={() => void selectDestination(target)}
                  >
                    {target.environment} · {target.title}
                    <span className="block text-xs text-muted-foreground">{target.root}</span>
                  </button>
                ))}
              </div>
            )}
            {dialog.kind === "migration" && dialog.destination && (
              <div role="status" className="text-sm wrap-anywhere">
                {dialog.error ? (
                  <p className="text-destructive-foreground">{dialog.error}</p>
                ) : !dialog.preview ? (
                  gt("Checking the destination…")
                ) : (
                  <>
                    {dialog.preview.target.model.model !== dialog.source.probe.model.model ? (
                      <p className="font-medium text-warning">
                        {gt("Model change")} · {dialog.source.probe.model.model} →{" "}
                        {dialog.preview.target.model.model}
                      </p>
                    ) : (
                      <p>
                        {dialog.preview.target.model.instanceId} ·{" "}
                        {dialog.preview.target.model.model}
                      </p>
                    )}
                    <p>
                      {dialog.preview.existing
                        ? gt("A copy already exists")
                        : gt(
                            "You can keep using the source thread. A new turn, queued message or model change requires confirmation again.",
                          )}
                    </p>
                  </>
                )}
              </div>
            )}
          </AlertDialogHeader>
          <AlertDialogFooter className={dialog.kind === "migration" ? "flex-wrap" : undefined}>
            <Button variant="outline" disabled={busy} onClick={close}>
              {gt("Cancel")}
            </Button>
            {dialog.kind === "migration" && dialog.destination && (
              <Button
                variant="outline"
                onClick={() => {
                  pendingScan.current?.abort();
                  setDialog({
                    kind: "migration",
                    source: dialog.source,
                    projects: dialog.projects,
                  });
                }}
              >
                {gt("Back")}
              </Button>
            )}
            {selection && (
              <Button disabled={busy} onClick={() => void confirm()}>
                {busy
                  ? gt("Importing…")
                  : dialog.kind === "import"
                    ? gt("Import session")
                    : dialog.preview?.existing
                      ? gt("Open")
                      : dialog.source.running
                        ? gt("Migrate after this turn")
                        : gt("Confirm migration")}
              </Button>
            )}
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    ),
  };
}

function CandidateInfo({ candidate }: { candidate: AgentSessionCandidate }) {
  return (
    <span className="block min-w-0 wrap-anywhere text-sm">
      <span className="block font-medium">{candidate.title || candidate.cwd}</span>
      <span className="block text-xs text-muted-foreground">
        {candidate.instanceId} · {new Date(candidate.updatedAt).toLocaleString()} · {candidate.cwd}
      </span>
    </span>
  );
}
