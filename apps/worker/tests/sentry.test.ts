import { describe, expect, it } from "vite-plus/test";

import { sentryOptions } from "../src/sentry.js";

describe("Worker Sentry configuration", () => {
  it("is disabled until an operator configures the secret", () => {
    expect(sentryOptions({})).toBeUndefined();
    expect(sentryOptions({ SENTRY_DSN: "   " })).toBeUndefined();
  });

  it("scrubs request and error data before any transport can receive it", async () => {
    const options = sentryOptions({ SENTRY_DSN: "https://public@example.invalid/1" })!;
    const event = await options.beforeSend!(
      {
        type: undefined,
        breadcrumbs: [{ message: "secret" }],
        extra: { secret: "secret" },
        message: "request-path-and-secret",
        request: { url: "https://api.example.test/secret" },
        user: { email: "secret@example.test" },
      },
      {},
    );
    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain("secret");
    expect(serialized).not.toContain("api.example.test");
  });

  it("keeps only the bounded error class as the exception value", async () => {
    const options = sentryOptions({ SENTRY_DSN: "https://public@example.invalid/1" })!;
    const event = await options.beforeSend!(
      {
        type: undefined,
        exception: {
          values: [
            { type: "Error", value: "RangeError" },
            { type: "Error", value: "/private/path?token=secret" },
            { type: "Error" },
          ],
        },
      },
      {},
    );
    expect(event?.exception?.values).toEqual([
      { type: "WorkerError", value: "RangeError" },
      { type: "WorkerError", value: "WorkerError" },
      { type: "WorkerError", value: "WorkerError" },
    ]);
  });

  it("keeps only the tags the Worker sets, with their fixed values", async () => {
    const options = sentryOptions({ SENTRY_DSN: "https://public@example.invalid/1" })!;
    const keep = await options.beforeSend!(
      {
        type: undefined,
        tags: { component: "worker", event: "bcd_embed_worker_error", url: "/secret" },
      },
      {},
    );
    expect(keep?.tags).toEqual({ component: "worker", event: "bcd_embed_worker_error" });
    const drop = await options.beforeSend!(
      { type: undefined, tags: { component: "/secret", event: "request-path-and-secret" } },
      {},
    );
    expect(drop?.tags).toBeUndefined();
  });

  it("does not read request bodies before the handler runs", () => {
    const options = sentryOptions({ SENTRY_DSN: "https://public@example.invalid/1" })!;
    expect(options.dataCollection).toEqual({ httpBodies: [] });
  });
});
