import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  EnvironmentId,
  NonNegativeInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const AgentSessionSource = Schema.Literals(["claudeAgent", "codex", "pi"]);
export type AgentSessionSource = typeof AgentSessionSource.Type;

export const AgentSessionImportSource = Schema.Struct({
  provider: AgentSessionSource,
  providerInstanceId: ProviderInstanceId,
  providerSessionId: TrimmedNonEmptyString,
  filePath: TrimmedNonEmptyString,
  size: NonNegativeInt,
  mtimeMs: Schema.NullOr(Schema.Number),
  device: Schema.Number,
  // A decimal string keeps file IDs above 2^53 (common on NTFS) exact. Older
  // records stored a number.
  inode: Schema.NullOr(Schema.Union([Schema.String, Schema.Number])),
  birthtimeMs: Schema.NullOr(Schema.Number),
});
export type AgentSessionImportSource = typeof AgentSessionImportSource.Type;

export const AgentSessionScanInput = Schema.Struct({ projectId: ProjectId });
export type AgentSessionScanInput = typeof AgentSessionScanInput.Type;

export const AgentSessionProjectGit = Schema.Struct({
  remoteKey: Schema.NullOr(Schema.String),
  repository: Schema.NullOr(Schema.String),
});
export type AgentSessionProjectGit = typeof AgentSessionProjectGit.Type;

export const AgentSessionProjectCandidate = Schema.Struct({
  path: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  projectId: Schema.optional(ProjectId),
  sources: Schema.Array(AgentSessionSource),
  threadCount: NonNegativeInt,
  lastActiveAt: Schema.NullOr(IsoDateTime),
  alreadyImported: Schema.Boolean,
  git: Schema.optionalKey(Schema.NullOr(AgentSessionProjectGit)),
});
export type AgentSessionProjectCandidate = typeof AgentSessionProjectCandidate.Type;

export const AgentSessionCandidate = Schema.Struct({
  id: TrimmedNonEmptyString,
  instanceId: ProviderInstanceId,
  title: Schema.String,
  updatedAt: IsoDateTime,
  cwd: Schema.String,
  threadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
});
export type AgentSessionCandidate = typeof AgentSessionCandidate.Type;

export const AgentSessionScanResult = Schema.Struct({
  candidates: Schema.Array(AgentSessionCandidate),
  warnings: Schema.Array(Schema.String),
  scannedAt: IsoDateTime,
});
export type AgentSessionScanResult = typeof AgentSessionScanResult.Type;

export const AgentSessionImportInput = Schema.Struct({
  projectId: ProjectId,
  candidateId: TrimmedNonEmptyString,
});
export type AgentSessionImportInput = typeof AgentSessionImportInput.Type;

export class AgentSessionImportProjectNotFoundError extends Schema.TaggedError<AgentSessionImportProjectNotFoundError>()(
  "AgentSessionImportProjectNotFoundError",
  { projectId: ProjectId },
) {
  override get message(): string {
    return `Project '${this.projectId}' does not exist.`;
  }
}

export class AgentSessionImportProjectChangedError extends Schema.TaggedError<AgentSessionImportProjectChangedError>()(
  "AgentSessionImportProjectChangedError",
  { projectId: ProjectId },
) {
  override get message(): string {
    return `Project '${this.projectId}' changed directories. Scan for projects again before importing history.`;
  }
}

export const AgentSessionImportResult = Schema.Struct({
  threadId: ThreadId,
  alreadyImported: Schema.Boolean,
  omitted: NonNegativeInt,
});
export type AgentSessionImportResult = typeof AgentSessionImportResult.Type;

export const AgentSessionReleaseNativeInput = Schema.Struct({
  threadId: ThreadId,
  expectedLastRunId: RunId.check(Schema.isUUID()),
});
export const AgentSessionReleaseNativeResult = Schema.Struct({
  nativeId: Schema.String.check(Schema.isUUID()),
  cwd: Schema.NonEmptyString,
  handoffId: Schema.String.check(Schema.isUUID()),
});
export const AgentSessionReclaimNativeInput = Schema.Struct({
  threadId: ThreadId,
  handoffId: AgentSessionReleaseNativeResult.fields.handoffId,
});
export const AgentSessionReclaimNativeResult = Schema.Struct({
  addedTurns: NonNegativeInt,
});

export const AgentSessionPrepareMigrationInput = Schema.Struct({
  threadId: ThreadId,
  expectedLastRunId: RunId.check(Schema.isUUID()),
  includeMetadata: Schema.Literal(true),
});
const MigrationProvider = {
  model: Schema.Struct({ instanceId: ProviderInstanceId, model: TrimmedNonEmptyString }),
  driver: Schema.Literals(["codex", "claude", "opencode", "pi", "antigravity"]),
};
export const AgentSessionMigrationProbe = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  lastRunId: RunId.check(Schema.isUUID()),
  ...MigrationProvider,
});
export type AgentSessionMigrationProbe = typeof AgentSessionMigrationProbe.Type;
export const AgentSessionMigrationTarget = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
  projectRoot: Schema.NonEmptyString,
  ...MigrationProvider,
});
export type AgentSessionMigrationTarget = typeof AgentSessionMigrationTarget.Type;
export const AgentSessionMigrationPreview = Schema.Struct({
  target: AgentSessionMigrationTarget,
  existing: Schema.NullOr(AgentSessionImportResult),
});
export type AgentSessionMigrationPreview = typeof AgentSessionMigrationPreview.Type;
export const AgentSessionMigrationReadyInput = Schema.Struct({ probe: AgentSessionMigrationProbe });
export const AgentSessionPreflightMigrationInput = Schema.Struct({
  projectId: ProjectId,
  probe: AgentSessionMigrationProbe,
});
export const AgentSessionMigration = Schema.Record(Schema.String, Schema.Json);
export type AgentSessionMigration = typeof AgentSessionMigration.Type;
export const AgentSessionAcceptMigrationInput = Schema.Struct({
  projectId: ProjectId,
  migration: AgentSessionMigration,
  expectedTarget: AgentSessionMigrationTarget,
});
export type AgentSessionAcceptMigrationInput = typeof AgentSessionAcceptMigrationInput.Type;
export const AgentSessionMigrationError = Schema.Struct({ error: Schema.String });

export class AgentSessionScanError extends Schema.TaggedError<AgentSessionScanError>()(
  "AgentSessionScanError",
  {
    operation: Schema.Literals(["read-settings", "read-projects"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to scan agent sessions during ${this.operation}.`;
  }
}
