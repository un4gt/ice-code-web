import {
  AuthProvidersManageScope,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettings,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildProviderInstanceOverridePatch,
  buildProviderSettingsRows,
  resolveRemoteOperateAccess,
} from "./ProviderSettingsPanel.logic";

describe("buildProviderInstanceOverridePatch", () => {
  const projectId = ProjectId.make("project-a");
  const instanceId = ProviderInstanceId.make("codex_work");

  it("writes the same choice to every checkout of the project", () => {
    const siblingId = ProjectId.make("project-a-worktree");
    const settings: Pick<ServerSettings, "projectSettingsOverrides"> = {
      projectSettingsOverrides: {
        [siblingId]: { newWorktreesStartFromOrigin: true },
      },
    };

    expect(
      buildProviderInstanceOverridePatch(settings, [projectId, siblingId], instanceId, false),
    ).toEqual({
      [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      [siblingId]: {
        newWorktreesStartFromOrigin: true,
        providerInstances: { [instanceId]: { enabled: false } },
      },
    });
  });

  it("resets the only override by clearing the whole project entry", () => {
    const settings: Pick<ServerSettings, "projectSettingsOverrides"> = {
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
      },
    };

    expect(
      buildProviderInstanceOverridePatch(settings, [projectId], instanceId, undefined),
    ).toEqual({ [projectId]: null });
  });

  it("sends providerInstances: {} explicitly when clearing the last instance override leaves other keys", () => {
    const settings: Pick<ServerSettings, "projectSettingsOverrides"> = {
      projectSettingsOverrides: {
        [projectId]: {
          newWorktreesStartFromOrigin: true,
          providerInstances: { [instanceId]: { enabled: true } },
        },
      },
    };

    expect(
      buildProviderInstanceOverridePatch(settings, [projectId], instanceId, undefined),
    ).toEqual({
      [projectId]: { newWorktreesStartFromOrigin: true, providerInstances: {} },
    });
  });
});

describe("remote operate access", () => {
  it("does not treat the old orchestration grant as provider management", () => {
    expect(
      resolveRemoteOperateAccess({
        session: {
          authenticated: true,
          scopes: ["orchestration:operate"],
          auth: { serverUpdateScope: "environment:maintain" },
        },
        isPending: false,
        hasError: false,
      }),
    ).toBe("denied");
  });

  it("accepts the orchestration grant from a server that predates providers:manage", () => {
    expect(
      resolveRemoteOperateAccess({
        session: { authenticated: true, scopes: ["orchestration:operate"], auth: {} },
        isPending: false,
        hasError: false,
      }),
    ).toBe("granted");
  });
  it("derives access from the environment session's granted scopes", () => {
    expect(
      resolveRemoteOperateAccess({
        session: { authenticated: true, scopes: [AuthProvidersManageScope] },
        isPending: false,
        hasError: false,
      }),
    ).toBe("granted");
    expect(
      resolveRemoteOperateAccess({
        session: { authenticated: true, scopes: ["orchestration:read"] },
        isPending: false,
        hasError: false,
      }),
    ).toBe("denied");
    expect(
      resolveRemoteOperateAccess({
        session: { authenticated: false },
        isPending: false,
        hasError: false,
      }),
    ).toBe("denied");
  });
});

describe("buildProviderSettingsRows", () => {
  const claudeDriver = ProviderDriverKind.make("claudeAgent");
  const codexDriver = ProviderDriverKind.make("codex");
  const visibleProviderSettings = [
    { provider: codexDriver, hasDefaultInstance: true },
    { provider: claudeDriver, hasDefaultInstance: true },
  ];

  it("promotes the server's built-in 'claude' instance instead of synthesizing a phantom 'claudeAgent' row", () => {
    const claudeId = ProviderInstanceId.make("claude");
    const codexId = ProviderInstanceId.make("codex");
    const rows = buildProviderSettingsRows({
      visibleProviderSettings,
      configuredInstances: {
        [codexId]: { driver: codexDriver, enabled: true },
        [claudeId]: { driver: claudeDriver, enabled: true },
      },
      serverProviders: [
        { instanceId: codexId, driver: codexDriver },
        { instanceId: claudeId, driver: claudeDriver },
      ],
    });

    const claudeRows = rows.filter((row) => row.driver === claudeDriver);
    expect(claudeRows).toHaveLength(1);
    expect(claudeRows[0]).toMatchObject({
      instanceId: claudeId,
      driver: claudeDriver,
      isDefault: true,
      isDirty: true,
    });
    expect(rows.some((row) => String(row.instanceId) === "claudeAgent")).toBe(false);
  });

  it("keeps 'claude' as the default row and lists additional custom Claude instances as non-default", () => {
    const claudeId = ProviderInstanceId.make("claude");
    const customId = ProviderInstanceId.make("claude-work");
    const rows = buildProviderSettingsRows({
      visibleProviderSettings,
      configuredInstances: {
        [customId]: { driver: claudeDriver, displayName: "Claude Work", enabled: true },
        [claudeId]: { driver: claudeDriver, enabled: true },
      },
      serverProviders: [
        { instanceId: claudeId, driver: claudeDriver },
        { instanceId: customId, driver: claudeDriver },
      ],
    });

    const claudeRows = rows.filter((row) => row.driver === claudeDriver);
    expect(claudeRows.map((row) => ({ id: row.instanceId, isDefault: row.isDefault }))).toEqual([
      { id: claudeId, isDefault: true },
      { id: customId, isDefault: false },
    ]);
  });

  it("uses serverProviders 'claude' even when configuredInstances has no explicit override", () => {
    const claudeId = ProviderInstanceId.make("claude");
    const rows = buildProviderSettingsRows({
      visibleProviderSettings,
      configuredInstances: {},
      serverProviders: [{ instanceId: claudeId, driver: claudeDriver }],
    });

    const claudeRows = rows.filter((row) => row.driver === claudeDriver);
    expect(claudeRows).toHaveLength(1);
    expect(claudeRows[0]).toMatchObject({
      instanceId: claudeId,
      isDefault: true,
      isDirty: false,
    });
  });

  it("preserves canonical 'claudeAgent' when the server exposes it directly", () => {
    const canonicalId = ProviderInstanceId.make("claudeAgent");
    const rows = buildProviderSettingsRows({
      visibleProviderSettings,
      configuredInstances: { [canonicalId]: { driver: claudeDriver, enabled: true } },
      serverProviders: [{ instanceId: canonicalId, driver: claudeDriver }],
    });

    const claudeRows = rows.filter((row) => row.driver === claudeDriver);
    expect(claudeRows).toHaveLength(1);
    expect(claudeRows[0]).toMatchObject({
      instanceId: canonicalId,
      isDefault: true,
    });
  });
});
