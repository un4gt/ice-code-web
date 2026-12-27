import { EnvironmentId, ProjectId, ThreadId, RunId, ProviderInstanceId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import { useAgentSessions } from "./AgentSessions";
import { SessionMigrationCoordinator } from "./SessionMigrationCoordinator";
import { pendingMigration, scheduleMigration, removeMigration } from "./sessionMigrationQueue";
import { migrationLinks, migrationSource } from "./sessionTargets";

const state = vi.hoisted(() => ({
  navigate: vi.fn(),
  prepare: vi.fn(),
  accept: vi.fn(),
  permit: vi.fn(),
  readShell: vi.fn(),
  shells: vi.fn(),
  ready: vi.fn(),
  preflight: vi.fn(),
  projection: vi.fn(),
  online: true,
  scope: "source",
}));
vi.mock(
  import("./EnvironmentSwitcher"),
  () => ({ useEnvironmentSwitcher: () => ({ scope: state.scope }) }) as never,
);
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
}));
vi.mock(import("~/state/shell"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await original()),
    liveShellEnvironmentIdsAtom: Atom.make(new Set(["source", "target"])) as never,
  };
});
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  readThreadShell: state.readShell,
  readThreadShells: state.shells,
  readProjects: (() =>
    ["source", "target", "acp", "old", "offline", "denied"].map((environmentId) => ({
      id: "same-project",
      title: "My project",
      environmentId,
      workspaceRoot: "/work/" + environmentId,
    }))) as never,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  readEnvironment: ((id: string) => ({
    label: id,
    connection: {
      phase: id === "offline" || (id === "target" && !state.online) ? "disconnected" : "connected",
    },
  })) as never,
  readEnvironmentProviders: ((id: string) => [
    { instanceId: "codex", driver: id === "acp" ? "acpRegistry" : "codex", enabled: true },
    { instanceId: "claude", driver: id === "acp" ? "acpRegistry" : "claudeAgent", enabled: true },
  ]) as never,
}));
vi.mock(import("~/state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await original()),
    environmentServerConfigsAtom: Atom.make(
      new Map(
        ["source", "target", "acp", "old", "offline", "denied"].map((id) => [
          id,
          {
            environment: {
              capabilities: {
                agentSessions: true,
                agentSessionMigrationPreflight: id !== "old" && id !== "source",
              },
            },
          },
        ]),
      ),
    ) as never,
  };
});
vi.mock(import("~/state/threads"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await original()),
    environmentThreadDetails: { quietThreadAtom: () => Atom.make(state.projection()) } as never,
    environmentThreadShells: { quietThreadShellAtom: () => Atom.make(null) } as never,
  };
});
vi.mock(import("~/state/agentSessions"), async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    prepareSessionMigration: {
      call: state.prepare,
      permissionAtom: (id: string) => Atom.make(state.permit(id)),
    },
    preflightSessionMigration: {
      call: state.preflight,
      permissionAtom: (id: string) => Atom.make(state.permit(id)),
    },
    sessionMigrationReady: { call: state.ready },
    agentSessionScan: {},
    agentSessionImport: {},
  } as never;
});
vi.mock(import("~/state/orchestration"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    orchestrationEnvironment: {
      ...actual.orchestrationEnvironment,
      acceptMigration: { call: state.accept },
    },
  } as never;
});
vi.mock(
  import("~/state/use-atom-command"),
  () => ({ useAtomCommand: (command: { call: unknown }) => command.call }) as never,
);

const ref = scopeThreadRef(EnvironmentId.make("source"), ThreadId.make("original"));
const runId = RunId.make("e3fee765-fb14-4148-8622-0e7d0cddac4c");
const model = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const probe = { ...ref, lastRunId: runId, model, driver: "codex" as const };
const target = {
  environmentId: EnvironmentId.make("target"),
  projectId: ProjectId.make("same-project"),
  projectRoot: "/work/target",
  model,
  driver: "codex" as const,
};
const migration = {
  ...probe,
  messages: [{ text: "private text" }],
  metadata: { pinnedAt: "2026-12-22T00:00:00Z", pinOrderKey: "order", activeOrderKey: "active" },
};
const shell = {
  providerInstanceId: "codex",
  modelSelection: { ...model, options: [{ value: "sensitive" }] },
  title: "Original",
  lineage: {},
  source: {},
  latestRun: { runId },
};
function setup() {
  const stored = pendingMigration(ref);
  if (stored) removeMigration(stored);
  state.online = true;
  state.scope = "source";
  state.projection.mockReset().mockReturnValue(null);
  state.shells.mockReset().mockReturnValue([]);
  state.preflight.mockReset().mockResolvedValue(AsyncResult.success({ target, existing: null }));
  state.ready.mockReset().mockResolvedValue(AsyncResult.success({ ready: true }));
  state.navigate.mockReset().mockResolvedValue(undefined);
  state.permit.mockReset().mockImplementation((id: string) => id !== "denied");
  state.prepare.mockReset().mockResolvedValue(AsyncResult.success(migration));
  state.accept.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { threadId: "copy", alreadyImported: false, omitted: 0 },
  });
  state.readShell.mockReset().mockReturnValue(shell);
}

function Harness() {
  const sessions = useAgentSessions(state.navigate);
  return (
    <>
      <button onClick={() => sessions.migrationAction(ref)?.()}>Migrate</button>
      <button
        onClick={() =>
          sessions
            .relatedActions(ref)
            .find((item) => item.id === "cancel-migration")
            ?.run()
        }
      >
        Cancel pending
      </button>
      {sessions.dialog}
      <SessionMigrationCoordinator />
    </>
  );
}

it.each(["success", "revoked", "changed", "different snapshot"])(
  "moves a confirmed snapshot only to the selected authorized peer (%s)",
  async (scenario) => {
    setup();
    state.prepare.mockImplementation(async () => {
      if (scenario === "revoked") state.permit.mockImplementation((id: string) => id === "source");
      if (scenario === "changed")
        state.readShell.mockReturnValue({
          ...shell,
          lineage: {},
          latestRun: { runId: RunId.make("ca5c7949-d160-4335-9d82-1ee9480e32a9") },
        });
      return {
        _tag: "Success",
        value:
          scenario === "different snapshot"
            ? { ...migration, model: { ...model, model: "different" } }
            : migration,
      };
    });
    await using _screen = await render(<Harness />);
    await page.getByRole("button", { name: "Migrate" }).click();
    const dialog = page.getByRole("alertdialog");
    await expect.element(dialog.getByText("/work/target")).toBeVisible();
    expect(dialog.getByText(/\/work\//).elements()).toHaveLength(1);
    await dialog.getByText("/work/target").click();
    expect(dialog.element().textContent).toContain("64 KB");
    expect(state.prepare).not.toHaveBeenCalled();
    expect(state.accept).not.toHaveBeenCalled();
    await dialog.getByRole("button", { name: "Confirm migration" }).click();
    await vi.waitFor(() => expect(dialog.elements()).toHaveLength(0));
    await vi.waitFor(() => expect(pendingMigration(ref)).toBeUndefined());
    expect(state.preflight.mock.calls[0]?.[0]).toEqual({
      environmentId: "target",
      input: { projectId: "same-project", probe },
    });
    expect(state.ready.mock.calls[0]?.[0]).toEqual({ environmentId: "source", input: { probe } });
    expect(state.prepare.mock.calls).toEqual([
      [
        {
          environmentId: ref.environmentId,
          input: { threadId: ref.threadId, expectedLastRunId: runId, includeMetadata: true },
        },
        { signal: expect.any(AbortSignal) },
      ],
    ]);
    if (scenario !== "success") {
      expect(state.accept).not.toHaveBeenCalled();
      expect(state.navigate).not.toHaveBeenCalled();
      return;
    }
    expect(state.accept.mock.calls).toEqual([
      [
        {
          environmentId: EnvironmentId.make("target"),
          input: { projectId: ProjectId.make("same-project"), migration, expectedTarget: target },
        },
        { signal: expect.any(AbortSignal) },
      ],
    ]);
    expect(state.accept.mock.calls[0]![0].input.migration).toBe(migration);
    expect(state.navigate.mock.calls).toEqual([[{ environmentId: "target", threadId: "copy" }]]);
  },
);

it("distinguishes copies from native imports and same-ID threads in other environments in both directions", () => {
  setup();
  const original = { ...shell, id: ref.threadId, environmentId: ref.environmentId };
  const copy = {
    ...original,
    environmentId: "target",
    source: { importedFrom: { ...ref, handoffId: "migration:" + runId } },
  };
  state.shells.mockReturnValue([
    original,
    copy,
    { ...original, environmentId: "third" },
    { ...copy, id: "external", source: { importedFrom: { ...ref, handoffId: "native" } } },
    {
      ...copy,
      id: "other",
      source: { importedFrom: { ...ref, environmentId: "third", handoffId: "migration:" + runId } },
    },
  ]);
  expect(migrationLinks(ref).map((link) => [link.ref, link.isSource])).toEqual([
    [{ ...ref, environmentId: "target" }, false],
  ]);
  state.readShell.mockReturnValue(copy);
  expect(
    migrationLinks({ ...ref, environmentId: target.environmentId }).map((link) => [
      link.ref,
      link.isSource,
    ]),
  ).toEqual([[ref, true]]);
});

it("uses Claude's wire driver, and excludes queued turns even when the shell still reports running", () => {
  setup();
  state.readShell.mockReturnValue({
    ...shell,
    modelSelection: { instanceId: "claude", model: "sonnet" },
    providerInstanceId: "claude",
    runtime: { status: "running", activeRunId: runId },
  });
  expect(migrationSource(ref)?.probe.driver).toBe("claude");
  state.projection.mockReturnValue({
    projection: {
      runs: [
        { id: runId, status: "running" },
        { id: "queued", status: "queued" },
      ],
    },
  });
  expect(migrationSource(ref)).toBeNull();
});

it.each(["complete", "changed", "queued", "cancel"])(
  "waits only for the confirmed run and never redirects after a wait (%s)",
  async (scenario) => {
    setup();
    state.readShell.mockReturnValue({
      ...shell,
      runtime: { status: "running", activeRunId: runId },
    });
    state.ready.mockResolvedValue(AsyncResult.success({ ready: false }));
    await using _screen = await render(<Harness />);
    await page.getByRole("button", { name: "Migrate" }).click();
    await page.getByText("/work/target").click();
    await page.getByRole("button", { name: "Migrate after this turn" }).click();
    await vi.waitFor(() => expect(state.ready).toHaveBeenCalledTimes(2));
    const stored = pendingMigration(ref)!;
    expect(stored).toEqual({ id: expect.any(String), probe, target });
    expect(state.prepare).not.toHaveBeenCalled();
    if (scenario === "cancel") await page.getByRole("button", { name: "Cancel pending" }).click();
    state.readShell.mockReturnValue(
      scenario === "changed"
        ? { ...shell, latestRun: { runId: "ca5c7949-d160-4335-9d82-1ee9480e32a9" } }
        : shell,
    );
    if (scenario === "queued")
      state.projection.mockReturnValue({
        projection: { runs: [{ id: "other", status: "queued" }] },
      });
    state.ready.mockResolvedValue(AsyncResult.success({ ready: true }));
    window.dispatchEvent(new Event("online"));
    await vi.waitFor(() => expect(pendingMigration(ref)).toBeUndefined());
    expect(state.prepare).toHaveBeenCalledTimes(scenario === "complete" ? 1 : 0);
    expect(state.accept).toHaveBeenCalledTimes(scenario === "complete" ? 1 : 0);
    expect(state.navigate).not.toHaveBeenCalled();
  },
);

it("keeps a starting provider in preflight and cancels its retry on Back", async () => {
  setup();
  state.preflight.mockResolvedValueOnce(
    AsyncResult.failure(Cause.fail({ message: "Initializing", retryable: true })),
  );
  await using _screen = await render(<Harness />);
  await page.getByRole("button", { name: "Migrate" }).click();
  const dialog = page.getByRole("alertdialog");
  await dialog.getByText("/work/target").click();
  await expect.element(dialog.getByText("Checking the destination…")).toBeVisible();
  const signal = state.preflight.mock.calls[0]![1].signal as AbortSignal;
  await dialog.getByRole("button", { name: "Back" }).click();
  expect(signal.aborted).toBe(true);
  expect(state.prepare).not.toHaveBeenCalled();
  expect(pendingMigration(ref)).toBeUndefined();
});

it("shows the actual target model and refuses an unavailable destination before sending any history", async () => {
  setup();
  state.preflight.mockResolvedValueOnce(
    AsyncResult.failure(Cause.fail({ message: "Missing model" })),
  );
  const changed = { ...target, model: { ...model, model: "fallback-model" } };
  state.preflight.mockResolvedValue(AsyncResult.success({ target: changed, existing: null }));
  await using _screen = await render(<Harness />);
  await page.getByRole("button", { name: "Migrate" }).click();
  const dialog = page.getByRole("alertdialog");
  await dialog.getByText("/work/target").click();
  await expect.element(dialog.getByText(/target project or model is unavailable/)).toBeVisible();
  expect(dialog.getByRole("button", { name: "Confirm migration" }).elements()).toHaveLength(0);
  await dialog.getByRole("button", { name: "Back" }).click();
  await dialog.getByText("/work/target").click();
  await expect.element(dialog.getByText(/gpt-5.4 → fallback-model/)).toBeVisible();
  expect(state.prepare).not.toHaveBeenCalled();
  await dialog.getByRole("button", { name: "Confirm migration" }).click();
  await vi.waitFor(() => expect(state.accept).toHaveBeenCalledOnce());
  expect(state.accept.mock.calls[0]![0].input.expectedTarget).toEqual(changed);
});

it.each(["switch", "cancel"])(
  "cannot take focus after a late acknowledgement (%s)",
  async (scenario) => {
    setup();
    const reply = Promise.withResolvers<unknown>();
    state.accept.mockReturnValue(reply.promise);
    await using screen = await render(<Harness />);
    await page.getByRole("button", { name: "Migrate" }).click();
    await page.getByText("/work/target").click();
    await page.getByRole("button", { name: "Confirm migration" }).click();
    await vi.waitFor(() => expect(state.accept).toHaveBeenCalledOnce());
    if (scenario === "switch") {
      state.scope = "other";
      await screen.rerender(<Harness />);
    } else {
      await page.getByRole("button", { name: "Cancel pending" }).click();
      expect(pendingMigration(ref)).toBeUndefined();
    }
    reply.resolve(
      AsyncResult.success({ threadId: "late-copy", alreadyImported: false, omitted: 0 }),
    );
    await reply.promise;
    await vi.waitFor(() => expect(pendingMigration(ref)).toBeUndefined());
    expect(state.navigate).not.toHaveBeenCalled();
  },
);

it.each(["startup", "legacy startup", "rejected"])(
  "only resumes temporary provider checks (%s)",
  async (scenario) => {
    setup();
    const cause =
      scenario === "legacy startup"
        ? Cause.die("The destination is still checking its provider. Retry shortly.")
        : Cause.fail({ message: "provider unavailable", retryable: scenario === "startup" });
    state.preflight.mockResolvedValueOnce(AsyncResult.failure(cause));
    expect(scheduleMigration(probe, target)).toBe(true);
    await using _screen = await render(<Harness />);
    await vi.waitFor(() => expect(state.preflight).toHaveBeenCalledOnce());
    if (scenario !== "rejected") {
      expect(pendingMigration(ref)).toBeDefined();
      window.dispatchEvent(new Event("online"));
    }
    await vi.waitFor(() => expect(pendingMigration(ref)).toBeUndefined());
    expect(state.preflight).toHaveBeenCalledTimes(scenario === "rejected" ? 1 : 2);
    expect(state.accept).toHaveBeenCalledTimes(scenario === "rejected" ? 0 : 1);
    expect(state.navigate).not.toHaveBeenCalled();
  },
);

it("reopens a lost acknowledgement after restart without replaying any history", async () => {
  setup();
  state.accept.mockResolvedValueOnce(
    AsyncResult.failure(Cause.fail({ _tag: "RemoteEnvironmentAuthFetchError" })),
  );
  {
    await using _first = await render(<Harness />);
    await page.getByRole("button", { name: "Migrate" }).click();
    await page.getByText("/work/target").click();
    await page.getByRole("button", { name: "Confirm migration" }).click();
    await vi.waitFor(() => expect(state.accept).toHaveBeenCalledOnce());
    const raw = localStorage.getItem("ice-code.session-migrations.v1")!;
    expect(JSON.parse(raw)).toEqual([{ id: expect.any(String), probe, target }]);
  }
  state.preflight.mockResolvedValue(
    AsyncResult.success({
      target,
      existing: { threadId: "existing", alreadyImported: true, omitted: 2 },
    }),
  );
  await using _second = await render(<Harness />);
  await vi.waitFor(() => expect(pendingMigration(ref)).toBeUndefined());
  expect(state.prepare).toHaveBeenCalledOnce();
  expect(state.accept).toHaveBeenCalledOnce();
  expect(state.navigate).not.toHaveBeenCalled();
});

it.each([
  "existing",
  "different model",
  "different root",
  "different source model",
  "denied",
  "resume",
])("rechecks a saved intent on reconnect (%s)", async (scenario) => {
  setup();
  state.online = false;
  expect(scheduleMigration(probe, target)).toBe(true);
  await using _screen = await render(<Harness />);
  expect(state.preflight).not.toHaveBeenCalled();
  state.online = true;
  if (scenario === "denied") state.permit.mockReturnValue(false);
  if (scenario === "different source model")
    state.readShell.mockReturnValue({ ...shell, modelSelection: { ...model, model: "other" } });
  state.preflight.mockResolvedValue(
    AsyncResult.success({
      target:
        scenario === "different model"
          ? { ...target, model: { ...model, model: "other" } }
          : scenario === "different root"
            ? { ...target, projectRoot: "/other" }
            : target,
      existing:
        scenario === "existing"
          ? { threadId: "existing", alreadyImported: true, omitted: 3 }
          : null,
    }),
  );
  window.dispatchEvent(new Event("online"));
  await vi.waitFor(() => expect(pendingMigration(ref)).toBeUndefined());
  expect(state.preflight).toHaveBeenCalledTimes(
    scenario === "denied" || scenario === "different source model" ? 0 : 1,
  );
  expect(state.prepare).toHaveBeenCalledTimes(scenario === "resume" ? 1 : 0);
  expect(state.accept).toHaveBeenCalledTimes(scenario === "resume" ? 1 : 0);
  expect(state.navigate).not.toHaveBeenCalled();
});
