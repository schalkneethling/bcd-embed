import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";
import { parse } from "yaml";

import { BCD_MANIFESTS, parseReviewApprovals } from "../scripts/freshness-policy.mjs";

const read = (path: string) => readFile(new URL(path, import.meta.url), "utf8");

// The fields of a parsed workflow step that these tests read.
type Step = {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
};

describe("freshness automation policy", () => {
  it("updates BCD from the root directory only, without changing existing cooldowns", async () => {
    const dependabot = parse(await read("../.github/dependabot.yml"));
    const npm = dependabot.updates.filter(
      (entry: { "package-ecosystem": string }) => entry["package-ecosystem"] === "npm",
    );
    expect(npm).toHaveLength(1);
    expect(npm[0].directory).toBe("/");
    expect(npm[0].directories).toBeUndefined();
    // Only the Playwright packages are grouped, so a BCD update stays in a pull request of its own.
    expect(Object.keys(npm[0].groups)).toEqual(["playwright"]);
    expect(npm[0].groups.playwright.patterns).toEqual([
      "playwright",
      "playwright-core",
      "@playwright/test",
    ]);
    expect(npm[0]["open-pull-requests-limit"]).toBe(10);
    expect(npm[0].cooldown["semver-patch-days"]).toBe(2);
  });

  it("copies every BCD manifest and the lockfile from the candidate into the trusted tree", async () => {
    const workflow = parse(await read("../.github/workflows/freshness.yml"));
    const step = workflow.jobs.freshness.steps.find(
      (step: { name: string }) =>
        step.name === "Generate candidate output with trusted source only",
    );
    const copied = step.run
      .split("\n")
      .filter((line: string) => line.trim().startsWith("cp candidate/"))
      .map((line: string) => line.trim().split(" ")[1]);
    expect(copied.sort()).toEqual(
      [...BCD_MANIFESTS, "pnpm-lock.yaml"].map((path) => `candidate/${path}`).sort(),
    );
  });

  it("uses a trusted base checkout and never grants an administrative merge bypass", async () => {
    const workflow = parse(await read("../.github/workflows/freshness.yml"));
    // pull_request_target is blocked on public repositories by default, and this job needs no secret.
    expect(workflow.on.pull_request_target).toBeUndefined();
    expect(workflow.on.pull_request.branches).toEqual(["main"]);
    expect(workflow.permissions).toEqual({ contents: "read" });
    const freshness = workflow.jobs.freshness;
    expect(freshness.if).toContain("user.id == 49699333");
    expect(freshness.if).toContain("head.repo.full_name == github.repository");
    expect(freshness.steps[0].with.ref).toBe("${{ github.event.pull_request.base.sha }}");
    expect(freshness.steps[1].with.ref).toBe("${{ github.event.pull_request.head.sha }}");
    const setup = freshness.steps.find((step: Step) => step.name === "Install pnpm");
    expect(setup.with.package_json_file).toBe("base/package.json");
    const gate = freshness.steps.find((step: Step) => step.id === "input");
    expect(gate.run.indexOf("install --frozen-lockfile --ignore-scripts")).toBeLessThan(
      gate.run.indexOf("node base/scripts/freshness-gate.mjs"),
    );
    for (const step of freshness.steps.filter((step: Step) => step.name?.startsWith("Generate "))) {
      expect(step.if).toBe("steps.input.outputs.kind == 'bcd'");
    }
    expect(workflow.jobs["enable-auto-merge"]).toBeUndefined();
    expect(workflow.jobs["notify-failure"]).toBeUndefined();
  });

  it("runs privileged follow-up from the default branch after Freshness, bound to the exact head", async () => {
    const workflow = parse(await read("../.github/workflows/freshness-followup.yml"));
    expect(workflow.on.workflow_run.workflows).toEqual(["Freshness"]);
    expect(workflow.on.workflow_run.types).toEqual(["completed"]);
    expect(workflow.on.pull_request).toBeUndefined();
    expect(workflow.on.pull_request_target).toBeUndefined();
    const merge = workflow.jobs["enable-auto-merge"];
    expect(merge.if).toContain("vars.BCD_EMBED_AUTO_MERGE_ENABLED == 'true'");
    expect(merge.if).toContain("github.event.workflow_run.conclusion == 'success'");
    expect(merge.permissions).toEqual({
      actions: "read",
      checks: "read",
      contents: "write",
      "pull-requests": "write",
    });
    const last = merge.steps.at(-1);
    expect(last.run).toBe("node scripts/enable-auto-merge.mjs");
    expect(last.env.PR_SHA).toBe("${{ github.event.workflow_run.head_sha }}");
    expect(last.env.FRESHNESS_RUN_ID).toBe("${{ github.event.workflow_run.id }}");
  });

  it("generates both output trees in parallel and waits for both before the gate", async () => {
    const workflow = parse(await read("../.github/workflows/freshness.yml"));
    const steps = workflow.jobs.freshness.steps;
    const generators = steps.filter((step: { name: string }) => step.name.startsWith("Generate "));
    expect(generators.map((step: { id: string }) => step.id)).toEqual([
      "generate-base",
      "generate-candidate",
    ]);
    for (const step of generators) expect(step.background).toBe(true);
    const wait = steps.findIndex((step: { wait?: string[] }) => step.wait !== undefined);
    expect(steps[wait].wait).toEqual(["generate-base", "generate-candidate"]);
    // A failed background step fails the wait, which skips the gate, so the gate never sees a half-built tree.
    expect(steps[wait + 1].name).toBe("Gate the generated output diff, not the input diff");
    expect(wait).toBeGreaterThan(steps.indexOf(generators.at(-1)));
  });

  it("reads reviewed approvals from the trusted base checkout only", async () => {
    const workflow = parse(await read("../.github/workflows/freshness.yml"));
    const gate = workflow.jobs.freshness.steps.find(
      (step: { name: string }) =>
        step.name === "Gate the generated output diff, not the input diff",
    );
    expect(gate.run).toContain("--approvals base/.github/freshness-approvals.json");
    expect(gate.run).not.toContain("candidate/.github");
    const approvals = JSON.parse(await read("../.github/freshness-approvals.json"));
    expect(() => parseReviewApprovals(approvals)).not.toThrow();
  });

  it("runs the full CI suite unless a pull request changes only the approvals file", async () => {
    const workflow = parse(await read("../.github/workflows/ci.yml"));
    const steps = workflow.jobs.check.steps;
    const scope = steps.find((step: { id?: string }) => step.id === "scope");
    expect(scope.if).toBe("github.event_name == 'pull_request'");
    for (const name of [
      "Check repository",
      "Validate generated artifacts at full BCD volume",
      "Check core mutation gate",
    ]) {
      expect(steps.find((step: { name: string }) => step.name === name).if).toBe(
        "steps.scope.outputs.approvals_only != 'true'",
      );
    }
    const root = await mkdtemp(join(tmpdir(), "bcd-ci-scope-"));
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
        {
          cwd: root,
        },
      );
    const scopeOf = async (files: string[]) => {
      for (const file of files) await writeFile(join(root, file), String(Math.random()));
      git("add", ".");
      git("commit", "-q", "-m", "change");
      // Inside .git, so the output file is never part of the next commit.
      const output = join(root, ".git", "github-output");
      await writeFile(output, "");
      execFileSync("bash", ["-e", "-c", scope.run], {
        cwd: root,
        env: { ...process.env, GITHUB_OUTPUT: output },
      });
      return readFile(output, "utf8");
    };
    try {
      git("init", "-q");
      await mkdir(join(root, ".github"));
      await scopeOf(["README.md"]);
      expect(await scopeOf([".github/freshness-approvals.json"])).toBe("approvals_only=true\n");
      expect(await scopeOf([".github/freshness-approvals.json", "README.md"])).toBe("");
      expect(await scopeOf(["README.md"])).toBe("");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps scheduled preparation local until a reviewed remote-write approval exists", async () => {
    const workflow = parse(await read("../.github/workflows/freshness-backstop.yml"));
    expect(workflow.on.schedule).toEqual([{ cron: "17 4 * * 1" }]);
    const publisher = workflow.jobs.publish;
    expect(workflow.jobs["prepare-artifacts"].if).toBe("github.ref == 'refs/heads/main'");
    expect(publisher.if).toContain("github.event_name == 'workflow_dispatch'");
    expect(publisher.if).toContain("github.ref == 'refs/heads/main'");
    expect(publisher.environment.name).toBe("bcd-embed-production");
    const publication = publisher.steps.at(-1);
    expect(publication.run).toContain("--execute-remote-write");
    expect(publication.env.APPROVAL).toBe("${{ secrets.BCD_EMBED_DIFF_APPROVAL }}");
    expect(workflow.jobs["notify-failure"].needs).toEqual(["prepare-artifacts", "publish"]);
    expect(workflow.jobs["notify-failure"].if).toContain("github.ref == 'refs/heads/main'");
    expect(
      publisher.steps.some((step: Step) => step.uses?.startsWith("actions/download-artifact@")),
    ).toBe(false);
    for (const job of [workflow.jobs["prepare-artifacts"], publisher]) {
      for (const step of job.steps.filter((step: Step) =>
        step.uses?.startsWith("actions/upload-artifact@"),
      )) {
        expect(step.with["include-hidden-files"]).toBe(true);
        expect(step.with.name).toContain("${{ github.run_attempt }}");
        // Never the directory itself: about 125,000 loose files overflowed upload-artifact's stack.
        expect(step.with.path).not.toMatch(/candidate-output(\s|$)/);
        expect(step.with.path).toContain("candidate-output.tar.gz");
      }
    }
  });

  it("packs the candidate tree into one archive that keeps hidden files", async () => {
    const workflow = parse(await read("../.github/workflows/freshness-backstop.yml"));
    const root = await mkdtemp(join(tmpdir(), "bcd-pack-"));
    try {
      for (const job of [workflow.jobs["prepare-artifacts"], workflow.jobs.publish]) {
        const steps = job.steps;
        const upload = steps.findIndex((step: { uses?: string }) =>
          step.uses?.startsWith("actions/upload-artifact@"),
        );
        // The archive is made by the step right before its upload.
        const pack = steps[upload - 1];
        expect(pack.run).toContain("candidate-output.tar.gz");
        await rm(join(root, "candidate-output"), { recursive: true, force: true });
        await mkdir(join(root, "candidate-output", "shards"), { recursive: true });
        await writeFile(join(root, "candidate-output", ".manifest"), "hidden");
        await writeFile(join(root, "candidate-output", "shards", "a.json"), "{}");
        execFileSync("bash", ["-e", "-c", pack.run], {
          env: { ...process.env, RUNNER_TEMP: root },
        });
        const listing = execFileSync("tar", ["-tzf", join(root, "candidate-output.tar.gz")], {
          encoding: "utf8",
        });
        expect(listing).toContain(".manifest");
        expect(listing).toContain("shards/a.json");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("passes the approval to the publisher only when the diff report is blocked", async () => {
    const workflow = parse(await read("../.github/workflows/freshness-backstop.yml"));
    const publication = workflow.jobs.publish.steps.at(-1);
    const root = await mkdtemp(join(tmpdir(), "bcd-publish-approval-"));
    // A stub publisher that records the arguments the step passes it.
    await mkdir(join(root, "packages/publisher/dist"), { recursive: true });
    await writeFile(
      join(root, "packages/publisher/dist/bin.js"),
      "process.stdout.write(JSON.stringify(process.argv.slice(2)));",
    );
    const publish = async (blocked: string[], approval: string) => {
      await writeFile(join(root, "publication-diff.json"), JSON.stringify({ blocked }));
      const stdout = execFileSync("bash", ["-e", "-c", publication.run], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          APPROVAL: approval,
          RUNNER_TEMP: root,
          R2_ACCOUNT_ID: "account",
          R2_BUCKET: "bucket",
        },
      });
      return JSON.parse(stdout) as string[];
    };
    try {
      // An unblocked diff publishes without the secret, and ignores a stale one.
      expect(await publish([], "")).not.toContain("--approval-file");
      expect(await publish([], '{"stale":true}')).not.toContain("--approval-file");

      const args = await publish(["Bootstrap has no approved baseline."], '{"approved":true}');
      const approvalFile = join(root, "approval.json");
      expect(args[args.indexOf("--approval-file") + 1]).toBe(approvalFile);
      expect(await readFile(approvalFile, "utf8")).toBe('{"approved":true}');
      expect(args).toContain("--execute-remote-write");

      // A blocked diff with no approval stops before the publisher runs.
      await expect(publish(["Bootstrap has no approved baseline."], "")).rejects.toThrow(
        /The diff is blocked/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("builds schema/core transitively on fresh generator and publisher runners", async () => {
    for (const path of [
      "../.github/workflows/freshness.yml",
      "../.github/workflows/freshness-backstop.yml",
    ]) {
      const workflow = parse(await read(path));
      for (const job of Object.values(workflow.jobs as Record<string, { steps?: Step[] }>)) {
        for (const step of job.steps ?? []) {
          for (const line of (step.run ?? "").split("\n")) {
            if (line.includes("--filter @bcd-embed/")) {
              expect(line).toMatch(
                /--recursive --filter @bcd-embed\/(generator|publisher)\.\.\. run build$/,
              );
            }
          }
        }
      }
    }
    const names = (filter: string) =>
      execFileSync(
        process.env.npm_execpath ?? "pnpm",
        [
          "--recursive",
          "--filter",
          filter,
          "exec",
          process.execPath,
          "-e",
          "console.log(JSON.parse(require('node:fs').readFileSync('package.json', 'utf8')).name)",
        ],
        { encoding: "utf8", timeout: 20_000 },
      )
        .trim()
        .split("\n")
        .sort();
    expect(names("@bcd-embed/generator...")).toEqual([
      "@bcd-embed/core",
      "@bcd-embed/generator",
      "@bcd-embed/schema",
    ]);
    expect(names("@bcd-embed/publisher...")).toEqual([
      "@bcd-embed/core",
      "@bcd-embed/generator",
      "@bcd-embed/publisher",
      "@bcd-embed/schema",
    ]);
  }, 60_000);

  it("reproduces the reviewed candidate window on repeated runs of one commit", async () => {
    const workflow = parse(await read("../.github/workflows/freshness-backstop.yml"));
    const run = workflow.jobs["prepare-artifacts"].steps.find(
      (step: Step) => step.id === "candidate",
    ).run;
    const block = run.slice(
      run.indexOf('eval "$('),
      run.indexOf("node packages/generator/dist/bin.js"),
    );
    const root = await mkdtemp(join(tmpdir(), "bcd-reviewed-window-"));
    try {
      const results: string[] = [];
      for (const attempt of [1, 2]) {
        const path = join(root, String(attempt));
        execFileSync("bash", ["-e", "-c", block], {
          env: { ...process.env, GITHUB_SHA: "HEAD", GITHUB_OUTPUT: path },
        });
        results.push(await readFile(path, "utf8"));
      }
      expect(results[0]).toBe(results[1]);
      expect(results[0]).toMatch(
        /^generated=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z\nexpires=\d{4}-\d{2}-\d{2}\n$/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("exports reservation timestamps explicitly and keeps builds and generation free of R2 secrets", async () => {
    const workflow = parse(await read("../.github/workflows/freshness-backstop.yml"));
    const steps = workflow.jobs.publish.steps;
    const reservation = steps.find((step: Step) => step.id === "reservation");
    const block = reservation.run.slice(reservation.run.indexOf("node - <<'NODE'"));
    const generation = steps.find(
      (step: Step) =>
        step.name ===
        "Generate the exact reviewed or reserved candidate without remote credentials",
    );
    expect(generation.env).toEqual({
      GENERATED: "${{ steps.reservation.outputs.generated }}",
      EXPIRES: "${{ steps.reservation.outputs.expires }}",
    });
    for (const step of steps.filter(
      (step: Step) => step.run?.includes("pnpm ") || step === generation,
    )) {
      expect(Object.keys(step.env ?? {}).some((key) => key.startsWith("R2_"))).toBe(false);
    }
    const root = await mkdtemp(join(tmpdir(), "bcd-window-"));
    try {
      await writeFile(
        join(root, "publication.json"),
        JSON.stringify({ generated: "2026-10-01T00:00:00Z", expires: "2026-12-30" }),
      );
      const outputPath = join(root, "output");
      execFileSync("bash", ["-e", "-c", block], {
        encoding: "utf8",
        env: { ...process.env, RUNNER_TEMP: root, GITHUB_OUTPUT: outputPath },
      });
      expect(await readFile(outputPath, "utf8")).toBe(
        "generated=2026-10-01T00:00:00Z\nexpires=2026-12-30\n",
      );
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});
