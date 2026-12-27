import {
  AgentSessionImportResult,
  AgentSessionMigrationError,
  type AgentSessionAcceptMigrationInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { RemoteEnvironmentAuthorization } from "../authorization/service.ts";
import type { PreparedConnection } from "../connection/model.ts";
import type { ManagedRelayDpopSigner } from "../relay/managedRelay.ts";
import {
  executeAuthenticatedEnvironmentHttpRequest,
  withOrchestrationProtocolHeader,
} from "./environmentHttpAuth.ts";

class SessionMigrationRejected extends Schema.TaggedError<SessionMigrationRejected>()(
  "SessionMigrationRejected",
  { message: Schema.String, retryable: Schema.Boolean },
) {}

const decodeImport = Schema.decodeUnknownEffect(AgentSessionImportResult);
const decodeRejection = Schema.decodeUnknownEffect(AgentSessionMigrationError);

export const postSessionMigration = Effect.fn("clientRuntime.state.postSessionMigration")(
  function* (
    connection: {
      readonly prepared: PreparedConnection;
      readonly signer: Option.Option<ManagedRelayDpopSigner["Service"]>;
      readonly remoteAuthorization: Option.Option<RemoteEnvironmentAuthorization["Service"]>;
    },
    payload: AgentSessionAcceptMigrationInput,
  ) {
    const response = yield* executeAuthenticatedEnvironmentHttpRequest({
      ...connection,
      group: "orchestration",
      method: "POST",
      url: (urls) => urls.acceptMigration(),
      timeoutMs: 60_000,
      requestInit: { cache: "no-store", redirect: "error" },
      request: ({ client, headers }) =>
        client
          .acceptMigration({
            payload,
            headers: withOrchestrationProtocolHeader(headers),
            responseMode: "response-only",
          })
          .pipe(
            Effect.flatMap((response) =>
              response.json.pipe(Effect.map((body) => ({ status: response.status, body }))),
            ),
          ),
      isUnauthorizedResponse: (response) => response.status === 401,
    });
    if (response.status === 200) return yield* decodeImport(response.body);
    const { error } = yield* decodeRejection(response.body);
    return yield* new SessionMigrationRejected({
      message: error,
      retryable: response.status === 503,
    });
  },
);
