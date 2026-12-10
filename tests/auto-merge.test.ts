import { describe, expect, it } from "vite-plus/test";

import {
  FRESHNESS_BCD_GATE_STEP,
  enableAutoMerge,
  freshnessBcdGate,
} from "../scripts/enable-auto-merge.mjs";

const sha = "a".repeat(40);
const repository = "example/bcd-embed";
const pull = {
  user: { login: "dependabot[bot]", id: 49699333, type: "Bot" },
  head: { sha, repo: { full_name: repository } },
  base: { ref: "main", repo: { full_name: repository } },
  state: "open",
};
type Job = {
  name: string;
  workflow_name: string;
  head_sha: string;
  status: string;
  conclusion: string | null;
  steps?: { name: string; conclusion: string }[];
};

const job: Job = {
  name: "check",
  workflow_name: "CI",
  head_sha: sha,
  status: "completed",
  conclusion: "success",
};
const freshnessJob: Job = {
  name: "freshness",
  workflow_name: "Freshness",
  head_sha: sha,
  status: "completed",
  conclusion: "success",
  steps: [
    { name: "Run the input gate", conclusion: "success" },
    { name: FRESHNESS_BCD_GATE_STEP, conclusion: "success" },
  ],
};
const env = {
  AUTO_MERGE_ENABLED: "true",
  FRESHNESS_RUN_ID: "7",
  GH_REPO: repository,
  PR_NUMBER: "123",
  PR_SHA: sha,
};

// A pull request object, or a function that returns one for the nth read of the pull endpoint.
type CandidatePull = typeof pull | ((read: number) => typeof pull);

const transport = (
  candidatePull: CandidatePull = pull,
  candidateJob: Job = job,
  candidateFreshness: Job = freshnessJob,
) => {
  const calls: string[][] = [];
  let reads = 0;
  const execute = (_command: string, args: string[]) => {
    calls.push(args);
    const [subcommand, endpoint = ""] = args;
    if (subcommand === "pr") return "";
    if (endpoint.includes("/pulls/")) {
      reads += 1;
      return JSON.stringify([
        typeof candidatePull === "function" ? candidatePull(reads) : candidatePull,
      ]);
    }
    if (endpoint.includes("/workflows/"))
      return JSON.stringify([
        { workflow_runs: [{ id: 42, head_sha: sha, event: "pull_request" }] },
      ]);
    // The Freshness run (id 7) and the CI run (id 42) have separate jobs endpoints.
    if (endpoint.includes("/runs/7/jobs")) return JSON.stringify([{ jobs: [candidateFreshness] }]);
    return JSON.stringify([{ jobs: [candidateJob] }]);
  };
  return { calls, execute };
};

describe("exact-head auto-merge integration", () => {
  it("defaults disabled and performs no API call", () => {
    const fake = transport();
    expect(enableAutoMerge({ env: {}, execute: fake.execute })).toEqual({
      enabled: false,
      reason: "operator_disabled",
    });
    expect(fake.calls).toEqual([]);
  });

  it("checks successful exact-head CI before enabling without an admin bypass", () => {
    const fake = transport();
    expect(enableAutoMerge({ env, execute: fake.execute })).toEqual({ enabled: true, sha });
    expect(fake.calls.at(-1)).toEqual([
      "pr",
      "merge",
      "123",
      "--auto",
      "--squash",
      "--match-head-commit",
      sha,
    ]);
    expect(fake.calls.filter((call) => call[1]?.includes("/pulls/"))).toHaveLength(2);
  });

  it.each(["failure", "neutral", "skipped", null])("blocks a %s CI conclusion", (conclusion) => {
    const fake = transport(pull, { ...job, conclusion });
    expect(() => enableAutoMerge({ env, execute: fake.execute })).toThrow(
      "CI / check must be SUCCESS",
    );
    expect(fake.calls.some((call) => call[0] === "pr")).toBe(false);
  });

  it("blocks stale heads, fork repositories, impersonated bots, and head movement", () => {
    for (const candidate of [
      { ...pull, user: { ...pull.user, id: 1 } },
      { ...pull, head: { ...pull.head, repo: { full_name: "attacker/fork" } } },
      { ...pull, head: { ...pull.head, sha: "b".repeat(40) } },
    ]) {
      const fake = transport(candidate);
      expect(() => enableAutoMerge({ env, execute: fake.execute })).toThrow(
        "trusted Dependabot PR",
      );
      expect(fake.calls.some((call) => call[0] === "pr")).toBe(false);
    }
    const stale = transport(pull, { ...job, head_sha: "b".repeat(40) });
    expect(() => enableAutoMerge({ env, execute: stale.execute })).toThrow(
      "CI / check must be SUCCESS",
    );
    const moved = transport((read: number) =>
      read === 1 ? pull : { ...pull, head: { ...pull.head, sha: "b".repeat(40) } },
    );
    expect(() => enableAutoMerge({ env, execute: moved.execute })).toThrow("trusted Dependabot PR");
    expect(moved.calls.some((call) => call[0] === "pr")).toBe(false);
  });

  it("requires the Freshness run ID", () => {
    const fake = transport();
    const { FRESHNESS_RUN_ID: _omitted, ...withoutRunId } = env;
    expect(() => enableAutoMerge({ env: withoutRunId, execute: fake.execute })).toThrow(
      "Freshness run ID",
    );
    expect(fake.calls).toEqual([]);
  });

  it.each([
    ["a failed gate step", { steps: [{ name: FRESHNESS_BCD_GATE_STEP, conclusion: "failure" }] }],
    ["a missing gate step", { steps: [] }],
    ["a failed job", { conclusion: "failure" }],
    ["a different head", { head_sha: "b".repeat(40) }],
    ["a different workflow", { workflow_name: "CI" }],
  ])("blocks %s in the Freshness run", (_label, change) => {
    const fake = transport(pull, job, { ...freshnessJob, ...change });
    expect(() => enableAutoMerge({ env, execute: fake.execute })).toThrow("must pass its BCD gate");
    expect(fake.calls.some((call) => call[0] === "pr")).toBe(false);
  });

  it("does nothing for an update the BCD gate skipped", () => {
    const fake = transport(pull, job, {
      ...freshnessJob,
      steps: [{ name: FRESHNESS_BCD_GATE_STEP, conclusion: "skipped" }],
    });
    expect(enableAutoMerge({ env, execute: fake.execute })).toEqual({
      enabled: false,
      reason: "not_a_bcd_update",
    });
    expect(fake.calls.some((call) => call[0] === "pr")).toBe(false);
  });

  it("stays quiet when Freshness skipped the job for a pull request that is not Dependabot's", () => {
    const fake = transport({ ...pull, user: { ...pull.user, id: 1 } }, job, {
      ...freshnessJob,
      conclusion: "skipped",
      steps: [],
    });
    expect(enableAutoMerge({ env, execute: fake.execute })).toEqual({
      enabled: false,
      reason: "not_a_bcd_update",
    });
  });

  it("classifies the gate step conclusion", () => {
    expect(freshnessBcdGate([freshnessJob], sha)).toBe("passed");
    expect(freshnessBcdGate([], sha)).toBe("missing");
  });
});
