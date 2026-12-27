import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { HttpClientError } from "effect/http";
import type * as Option from "effect/Option";

import type { RemoteEnvironmentAuthorization } from "../authorization/service.ts";
import type { PreparedConnection } from "../connection/model.ts";
import type { ManagedRelayDpopSigner } from "../relay/managedRelay.ts";
import {
  executeAuthenticatedEnvironmentHttpRequest,
  withOrchestrationProtocolHeader,
} from "./environmentHttpAuth.ts";

interface ThreadHttpInput {
  readonly prepared: PreparedConnection;
  readonly threadId: ThreadId;
  readonly signer: Option.Option<ManagedRelayDpopSigner["Service"]>;
  readonly remoteAuthorization?: Option.Option<RemoteEnvironmentAuthorization["Service"]>;
}

export const fetchEnvironmentThreadMarkdown = Effect.fn(
  "clientRuntime.state.fetchEnvironmentThreadMarkdown",
)(function* (input: ThreadHttpInput) {
  const params = { threadId: input.threadId };
  return yield* executeAuthenticatedEnvironmentHttpRequest({
    ...input,
    group: "orchestration",
    method: "GET",
    url: (urls) => urls.threadMarkdown({ params }),
    timeoutMs: 60_000,
    requestInit: { cache: "no-store", redirect: "error" },
    request: ({ client, headers }) =>
      client
        .threadMarkdown({
          params,
          headers: withOrchestrationProtocolHeader(headers),
          responseMode: "response-only",
        })
        .pipe(
          Effect.flatMap((response) => {
            const request = response.request;
            if (response.status !== 200) {
              return Effect.fail(
                new HttpClientError.HttpClientError({
                  reason: new HttpClientError.StatusCodeError({ request, response }),
                }),
              );
            }
            const contentType = response.headers["content-type"]
              ?.split(";", 1)[0]
              ?.trim()
              .toLowerCase();
            if (contentType !== "text/markdown") {
              return Effect.fail(
                new HttpClientError.HttpClientError({
                  reason: new HttpClientError.DecodeError({
                    request,
                    response,
                    cause: contentType,
                  }),
                }),
              );
            }
            return response.text;
          }),
        ),
  });
});

export const fetchEnvironmentThreadTranscript = Effect.fn(
  "clientRuntime.state.fetchEnvironmentThreadTranscript",
)(function* (input: ThreadHttpInput) {
  return yield* executeAuthenticatedEnvironmentHttpRequest({
    ...input,
    group: "orchestration",
    method: "GET",
    url: (urls) => urls.threadTranscript({ params: { threadId: input.threadId } }),
    timeoutMs: 60_000,
    request: ({ client, headers }) =>
      client.threadTranscript({
        params: { threadId: input.threadId },
        headers: withOrchestrationProtocolHeader(headers),
      }),
  });
});
