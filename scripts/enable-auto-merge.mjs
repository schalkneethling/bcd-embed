import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const assertTrustedPullRequest = (pull, repository, sha) => {
  if (
    pull.user?.login !== "dependabot[bot]" ||
    pull.user?.id !== 49699333 ||
    pull.user?.type !== "Bot" ||
    pull.head?.repo?.full_name !== repository ||
    pull.base?.repo?.full_name !== repository ||
    pull.base?.ref !== "main" ||
    pull.head?.sha !== sha ||
    pull.state !== "open"
  ) {
    throw new Error("Auto-merge requires an open, trusted Dependabot PR at the checked head.");
  }
};

/** The `freshness.yml` step that runs only for a BCD update. Its conclusion tells the two kinds apart. */
export const FRESHNESS_BCD_GATE_STEP = "Gate the generated output diff, not the input diff";

/**
 * Read the finished `Freshness` run's jobs for this exact head. `passed`: the BCD output gate ran
 * and succeeded. `not_bcd`: nothing to merge automatically, because the job was skipped (the pull
 * request is not from Dependabot) or it succeeded without that step (another kind of update).
 * `missing`: no successful `freshness` job at this head, or the gate step failed.
 */
export const freshnessBcdGate = (jobs, sha) => {
  const own = jobs.filter(
    (candidate) =>
      candidate.workflow_name === "Freshness" &&
      candidate.name === "freshness" &&
      candidate.head_sha === sha &&
      candidate.status === "completed",
  );
  if (own.length === 1 && own[0].conclusion === "skipped") return "not_bcd";
  const job = own.find((candidate) => candidate.conclusion === "success");
  const step = job?.steps?.find((candidate) => candidate.name === FRESHNESS_BCD_GATE_STEP);
  if (step?.conclusion === "success") return "passed";
  if (step?.conclusion === "skipped") return "not_bcd";
  return "missing";
};

export const hasSuccessfulExactHeadCheck = (jobs, sha) =>
  jobs.some(
    (job) =>
      job.workflow_name === "CI" &&
      job.name === "check" &&
      job.head_sha === sha &&
      job.status === "completed" &&
      job.conclusion === "success",
  );

/**
 * @param {object} [options]
 * @param {Record<string, string | undefined>} [options.env]
 * @param {(command: string, args: string[], options: { encoding: "utf8", timeout?: number }) => string} [options.execute]
 *   Runs `gh` and returns its standard output. Tests pass a fake.
 */
export const enableAutoMerge = ({ env = process.env, execute = execFileSync } = {}) => {
  if (env.AUTO_MERGE_ENABLED !== "true") {
    return { enabled: false, reason: "operator_disabled" };
  }
  const {
    FRESHNESS_RUN_ID: freshnessRunId,
    GH_REPO: repository,
    PR_NUMBER: number,
    PR_SHA: sha,
  } = env;
  if (
    !repository ||
    !/^\d+$/.test(number ?? "") ||
    !/^\d+$/.test(freshnessRunId ?? "") ||
    !/^[a-f0-9]{40}$/.test(sha ?? "")
  ) {
    throw new Error(
      "Auto-merge requires repository, numeric PR number, Freshness run ID, and exact head SHA.",
    );
  }
  const api = (endpoint) =>
    JSON.parse(execute("gh", ["api", endpoint, "--paginate", "--slurp"], { encoding: "utf8" }));
  const pullEndpoint = `repos/${repository}/pulls/${number}`;
  const freshnessJobs = api(
    `repos/${repository}/actions/runs/${freshnessRunId}/jobs?filter=latest&per_page=100`,
  ).flatMap((page) => page.jobs);
  const gate = freshnessBcdGate(freshnessJobs, sha);
  // A skipped job or step is quiet: it is not a pull request this script merges, so it is no alert.
  if (gate === "not_bcd") return { enabled: false, reason: "not_a_bcd_update" };
  assertTrustedPullRequest(api(pullEndpoint)[0], repository, sha);
  if (gate !== "passed") {
    throw new Error("Freshness / freshness must pass its BCD gate at the exact checked PR head.");
  }
  const runs = api(`repos/${repository}/actions/workflows/ci.yml/runs?head_sha=${sha}&per_page=100`)
    .flatMap((page) => page.workflow_runs)
    .filter((run) => run.head_sha === sha && run.event === "pull_request")
    .sort((left, right) => right.id - left.id);
  const [latestRun] = runs;
  if (!latestRun) throw new Error("No CI run exists at the exact checked PR head.");
  if (latestRun.status !== "completed") {
    execute(
      "gh",
      ["run", "watch", String(latestRun.id), "--exit-status", "--compact", "--interval", "15"],
      {
        encoding: "utf8",
        timeout: 12 * 60 * 1000,
      },
    );
  }
  const jobs = api(
    `repos/${repository}/actions/runs/${latestRun.id}/jobs?filter=latest&per_page=100`,
  ).flatMap((page) => page.jobs);
  if (!hasSuccessfulExactHeadCheck(jobs, sha)) {
    throw new Error("CI / check must be SUCCESS at the exact checked PR head before auto-merge.");
  }
  // Re-read immediately before the write; the merge command also enforces this SHA.
  assertTrustedPullRequest(api(pullEndpoint)[0], repository, sha);
  execute("gh", ["pr", "merge", number, "--auto", "--squash", "--match-head-commit", sha], {
    encoding: "utf8",
  });
  return { enabled: true, sha };
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(`${JSON.stringify(enableAutoMerge())}\n`);
}
