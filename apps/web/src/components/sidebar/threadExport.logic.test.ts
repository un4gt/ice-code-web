import { ProviderInstanceId, ProviderThreadId, ThreadId, RunId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { codexCopyRunId, isBuiltinSessionProvider, validCodexCopy } from "./threadExport.logic";

it("limits Markdown to the built-in Ice instances and excludes generic ACP", () => {
  for (const driver of ["codex", "pi", "opencode", "antigravity"]) {
    expect(isBuiltinSessionProvider(driver, driver)).toBe(true);
    expect(isBuiltinSessionProvider(driver, "acpRegistry")).toBe(false);
    expect(isBuiltinSessionProvider("custom", driver)).toBe(false);
  }
  expect(isBuiltinSessionProvider("claude", "claudeAgent")).toBe(true);
  expect(isBuiltinSessionProvider("claude", "acpRegistry")).toBe(false);
  expect(isBuiltinSessionProvider("acpRegistry", "acpRegistry")).toBe(false);
});

it("uses only a loaded last Ice run and rejects outstanding work anywhere in the projection", () => {
  const id = RunId.make("dc1b5bb6-b8bb-4371-9b96-8294d391a241");
  const providerThreadId = ProviderThreadId.make("native-thread");
  const shell = {
    activeProviderThreadId: providerThreadId,
    latestRun: { runId: id },
    forkedFrom: null,
  };
  const last = {
    id,
    providerThreadId,
    providerTurnId: "native-turn",
    status: "completed" as const,
    providerInstanceId: ProviderInstanceId.make("codex"),
  };
  const earlier = {
    ...last,
    id: RunId.make("earlier"),
    providerInstanceId: ProviderInstanceId.make("pi"),
  };
  const runs = [earlier, last];
  const projection = { runs, subagents: [] };
  expect(codexCopyRunId(shell, { runs, subagents: [{ status: "completed" }] })).toBe(id);
  expect(codexCopyRunId(shell, undefined)).toBeNull();
  expect(codexCopyRunId(shell, { runs: [], subagents: [] })).toBeNull();
  expect(
    codexCopyRunId(shell, { runs: [{ ...last, providerTurnId: null }], subagents: [] }),
  ).toBeNull();
  expect(codexCopyRunId({ ...shell, activeProviderThreadId: null }, projection)).toBeNull();
  const fork = {
    activeProviderThreadId: ProviderThreadId.make("new-native-thread"),
    latestRun: null,
    forkedFrom: { type: "run" as const, threadId: ThreadId.make("parent"), runId: id },
  };
  expect(codexCopyRunId(fork, projection)).toBe(id);
  expect(codexCopyRunId({ ...fork, latestRun: shell.latestRun }, projection)).toBeNull();
  expect(
    codexCopyRunId(shell, { runs: [{ ...last, id: RunId.make("native-id") }], subagents: [] }),
  ).toBeNull();
  expect(codexCopyRunId(shell, { runs: [{ ...earlier, id }], subagents: [] })).toBeNull();
  for (const status of ["queued", "preparing", "starting", "running", "waiting"] as const) {
    expect(
      codexCopyRunId(shell, { runs: [{ ...earlier, status }, last], subagents: [] }),
    ).toBeNull();
  }
  for (const status of ["pending", "running", "waiting"] as const) {
    expect(codexCopyRunId(shell, { runs, subagents: [{ status }] })).toBeNull();
  }
});

it("accepts only a UUID as the argument of codex resume", () => {
  const nativeId = "c7e3de2e-dd39-4c91-b661-46ba0b8ecf65";
  const cwd = "/work tree & tools";
  expect(validCodexCopy({ nativeId, cwd })).toBe(true);
  for (const suffix of [" && exit", "\nexit", " --help", "\n"]) {
    expect(validCodexCopy({ nativeId: nativeId + suffix, cwd })).toBe(false);
  }
});
