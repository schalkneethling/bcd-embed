# Phase 5: freshness and observability

## Automated BCD updates

Dependabot watches the repository root only (`directory: "/"`). Four manifests
pin `@mdn/browser-compat-data` exactly: `core`, `generator`, `schema` (a
devDependency used only to regenerate source fixtures by hand), and `worker`.
In a pnpm workspace, one root update rewrites every member's manifest and the
single `pnpm-lock.yaml` together. Per-folder Dependabot entries cannot update
the shared lockfile, so they produced manifest-only pull requests that fail
`pnpm install --frozen-lockfile`; they were removed, along with the separate
BCD group, which the root entry makes unnecessary. It preserves the
repository's existing daily schedule and cooldown values. The generator reads
its required BCD version from its own exact dependency declaration; do not
create a second source pin.

The npm `open-pull-requests-limit` is 10 rather than Dependabot's default of 5.
Dependabot raises no new version-update pull requests while that many are
open. Two Dependabot runs reported creating a BCD pull request that does not
exist, most likely because five npm pull requests were already open. A BCD
update should not be held back by unrelated bumps.

Tests must not hard-code the BCD version or live BCD values. They import
`BCD_VERSION` from the generator (derived from its manifest) or use synthetic
data, so a routine BCD bump needs no test edits. The one exception is the schema
package's `source-fragments.json`, a frozen BCD 8.1.3 snapshot.

`Freshness` runs only for same-repository Dependabot pull requests targeting `main`.
The guard verifies login, immutable account ID `49699333`, bot type, and both
head and base repositories. Its
`pull_request` workflow checks out the base SHA as trusted source and
the candidate SHA as data. It uses `pull_request`, not `pull_request_target`,
because GitHub blocks `pull_request_target` in public repositories by default
and the gate needs neither a write token nor a secret. A Dependabot
`pull_request` run has a read-only token and no repository secrets. The
workflow file comes from the merge commit, so a pull request that edits
`freshness.yml` runs its own edit. That edit can change only the result of the
required `Freshness / freshness` check, and a maintainer reviews it before merge.
Anything that needs a write token or a secret lives in `freshness-followup.yml`. It rejects any changed path beyond the four BCD
manifests and `pnpm-lock.yaml`, confirms all four pins match, and checks the
candidate lock integrity against npm's public registry. Candidate source is
never built or executed. The base generator produces both output trees, in
parallel as background steps, followed by a `wait` that fails the job if either
failed;
candidate manifests and lockfile are copied into a trusted base tree and
installed with `--ignore-scripts`. Trusted base dependencies are installed before
the YAML parser runs. Structural lockfile checks reject arbitrary BCD tarballs,
importer changes, snapshot dependencies, and unrelated package changes. A
registry deprecation notice is the one difference allowed on other packages:
pnpm adds one whenever it regenerates the lockfile after a package is
deprecated, and the notice changes neither the version nor the integrity. The
trusted generator's output-diff policy validates contracts and compares semantic
changes with provenance normalized, enforcing reviewed thresholds. Non-BCD
dependency updates skip generation and cannot enable BCD auto-merge.

### Reviewed approvals for blocked diffs

Upstream sometimes removes more features than the policy allows in one update,
for example when several BCD releases land together. A maintainer then approves
that specific change by adding an entry to `.github/freshness-approvals.json`
through a normal pull request to `main`:

```json
[
  {
    "baselineVersion": "8.1.3",
    "candidateVersion": "8.1.7",
    "baselineSemanticDigest": "<baselineSemanticDigest from the failed report>",
    "candidateSemanticDigest": "<semanticDigest from the failed report>",
    "reason": "Upstream removed these 115 features across 8.1.4 to 8.1.7."
  }
]
```

The gate reads this file from the trusted base checkout, never from the
candidate, so a Dependabot pull request cannot approve itself. An entry binds
the semantic digests of both trees rather than their exact digests. The exact
digests include the generation timestamp, which changes on every run, so an
exact-digest approval could never match the rerun that follows a rebase. The
semantic digests leave out timestamps, snapshot IDs, and versions but cover
every feature, index, and browser record, so any change to the generated
content on either side invalidates the entry. A matching entry passes only
this pull request gate, and the report records it as `reviewApproval`.
Publication still requires its own exact-digest approval, described below. An
entry that matches nothing has no effect, so stale entries never fail a later
update, and bootstrap (an empty baseline) can never match.

A pull request that changes only the approvals file changes no code, so CI runs
just the format check and `scripts/validate-freshness-approvals.mjs` for it,
which take seconds instead of the full suite's minutes. The `check` job still
runs and reports, because the ruleset requires it. Any other changed file, a
diff that cannot be listed, and every push to `main` run the full suite.

### Approving a blocked BCD update

Use this procedure only when the `freshness` job fails in its last step, "Gate
the generated output diff, not the input diff". A failure in an earlier step,
such as "Candidate lockfile changes data beyond the BCD package", means the
pull request changes more than BCD. An approval cannot fix that, because the
approval is only checked after the input checks pass.

1. **Read the report.** Open the failed `freshness` job on the Dependabot pull
   request. The last step prints one line of JSON. Check that `blocked` lists
   only magnitude reasons, and note `baselineVersion`, `candidateVersion`,
   `baselineSemanticDigest`, `semanticDigest`, and the `features` counts.
2. **Check the change against upstream.** Compare the counts with BCD's release
   notes for every release in the range, for example with
   `gh release view v8.1.5 -R mdn/browser-compat-data`. For 8.1.3 to 8.1.7, the
   release notes listed 12, 46, 21, and 36 removals, which added up to the 115
   the report counted. If the numbers don't match, investigate the generator
   before approving anything.
3. **Add the entry.** On a branch from `main`, append an entry to
   `.github/freshness-approvals.json`. Copy `baselineSemanticDigest` into
   `baselineSemanticDigest`, and copy the report's `semanticDigest` into
   `candidateSemanticDigest`. Write a reason that says what upstream changed.
   Keep the file as two-space JSON with a trailing newline, which is what
   `JSON.stringify(entries, null, 2)` produces, because CI checks its format.
   Run `node scripts/validate-freshness-approvals.mjs` to check the entry.
4. **Merge the approval.** Open a pull request that changes only that file.
   CI takes the fast path described above.
5. **Rerun the gate.** Comment `@dependabot rebase` on the BCD pull request.
   The ruleset requires it to be up to date with `main` anyway, and the rebase
   reruns Freshness against the new approvals file. The passing report shows
   the matching entry under `reviewApproval`. Merge once `check` also passes.

Take the digests from the CI report rather than generating the trees locally.
Generation needs a case-sensitive filesystem (see
[`04-phase3-generator-validation.md`](./04-phase3-generator-validation.md)),
so it fails on a default macOS volume. The CI report is also the run the gate
actually checks. An entry keeps matching across rebases and reruns. It stops
matching if the generated content on either side changes, for example when a
generator change lands on `main` first. In that case, repeat the procedure with
the new report.

A contract change, such as contract 1.1.0 (issue #191), needs no entry here.
The gate runs only for Dependabot pull requests and generates both trees with
the trusted base code, so both always carry the same contract. An entry for a
contract change would never match a report. Its publication needs only the
exact-digest publication approval below.

This approval and the publication approval are separate:

| | Pull request gate approval | Publication approval |
| --- | --- | --- |
| Where it lives | `.github/freshness-approvals.json` on `main`, added by pull request | The `BCD_EMBED_DIFF_APPROVAL` secret, or the publisher's `--approval-file` |
| What it binds | Both versions and both semantic digests | Both exact digests |
| Survives a rebase or rerun | Yes, because timestamps are left out | No, because it matches exact bytes |
| What it lets through | The Dependabot pull request's `freshness` check | A manual publication to R2 |

Lockfile validation takes O(L log L) time and O(L) space for L parsed lockfile
entries (canonical key sorting); it never scans the BCD dataset. Output comparison
uses the generator's bounded-memory semantic diff and its documented complexity.

Auto-merge defaults off. Prerequisites before turning it on:

- The repository setting "Allow auto-merge" must be enabled; without it
  `gh pr merge --auto` fails.
- The `protect-default-branch` ruleset requires `check` and `screen-readers`.
  `Freshness / freshness` must be added as a required check before setting
  `BCD_EMBED_AUTO_MERGE_ENABLED`.

The merge job lives in `freshness-followup.yml`, a `workflow_run` workflow that
starts when `Freshness` completes. GitHub always reads a `workflow_run`
definition from the default branch, so a pull request cannot change it. The job
needs `contents: write` (in addition to `pull-requests: write`) because enabling
auto-merge is a write to the repository. The workflow's top-level permissions
stay read-only, and the job only checks out the default branch and runs its
script; it never checks out or runs candidate code, which is what makes the
broader permission safe. Everything it reads from the triggering run (the pull
request number, the head SHA, the run ID) is treated as data, and the script
checks it against the API: the pull request must be an open, same-repository
Dependabot pull request whose head is that SHA, and the `Freshness` run's
`freshness` job must have passed its output-diff step at that SHA. A pull
request whose `Freshness` job was skipped, or whose BCD step was skipped
because the update was not a BCD update, is left alone without an alert.

Set repository variable `BCD_EMBED_AUTO_MERGE_ENABLED`
to exactly `true` only after configuring the rules below. The script waits
for the latest CI run at the checked candidate SHA and verifies `CI / check`
has `success`, not skipped or neutral. It rechecks the trusted PR immediately
before `gh pr merge --auto --squash --match-head-commit`; no administrative
bypass. Explicit CI verification matters because `--auto` can merge immediately
when required-check rules are absent. Before enabling it, an
operator must make both `CI / check` and `Freshness / freshness` required
status checks in the repository ruleset; GitHub then waits for those checks on
the current head before merging. If that ruleset is absent, auto-merge is not a
valid deployment control.

## Publication checkpoint: local by default

The weekly backstop validates `main`, performs a full-volume generation check,
and preserves an immutable GitHub Actions candidate artifact. It does not
provision Cloudflare, upload to R2, or deploy a Worker.

The backstop also runs on every push to `main`. Merges made through
`GITHUB_TOKEN`, which includes auto-merged BCD bumps, do not trigger `push`
workflows, so those commits do not get the per-commit backstop run. The weekly
schedule or a manual dispatch covers them.

The existing protected manual publish job requires dispatch from `main`, an
operator request, and the configured `bcd-embed-production` environment controls.
It restores the exact published candidate from private durable R2 controls into
an empty local directory. GitHub Actions artifacts are review evidence, not
baseline authority. It generates the candidate in the same run.
The publisher parses `BCD_EMBED_DIFF_APPROVAL`; its
baseline and candidate hashes must match those output trees before its explicit
`--execute-remote-write`, account, bucket, and credentials are accepted. An
environment variable alone is never approval. Record that reviewed hash with
the release; a stale or arbitrary approval must block publication. Before
regenerating, the protected job reads the publisher reservation for the
deterministic snapshot ID. A prior reservation supplies its exact `generated`
and `expires` values, so a resumed run cannot change bytes under that snapshot
ID. Bootstrap has no reservation and remains blocked by the same exact-hash
approval before any remote write.

The review candidate's generation window derives from the trusted commit time,
not a changing workflow wall clock; rerunning the same revision reproduces its
bytes. A durable reservation overrides that window for interrupted publication.
Generated/expires values are exported as step outputs and explicitly provided to
the generator. Install/build and generation steps receive no R2 credentials.
Only durable read operations and the explicit publisher receive them.
Both ordinary and protected candidate artifacts upload the tree as one
`candidate-output.tar.gz`, because about 125,000 loose files made
`upload-artifact` fail with "Maximum call stack size exceeded" (BCD 8.1.12 was
the first release over the limit). `tar` keeps hidden files, so both archives
preserve the hidden manifest;
the protected exact candidate remains available if approval blocks publication.
Publication failures participate in Sentry notifications.

Manual-only publication is the explicitly approved scope. Push and scheduled
runs prepare local artifacts; only a dispatch from `main` with `publish=true`
can enter protected publication. No automatic production publication is
configured.

Update (14 November 2026): exact-hash approval was first required for every
manual publication. It is now required only when the diff gate blocks the
change, including bootstrap. The publish step passes `BCD_EMBED_DIFF_APPROVAL`
only for a blocked report, because the publisher rejects any approval whose
digests do not match, so a stored approval would otherwise fail every routine
publication after the one it was written for. The publisher still repeats the
gate against the live snapshot before writing.
Non-main dispatches cannot run preparation or credentialed failure notification.
Artifact names include the run attempt so rerun-all does not collide with an
earlier immutable upload. Builds include workspace dependencies in topological
order; fresh runners need no pre-existing schema/core output. No Cloudflare
resources, secrets, or live data were changed during this checkpoint.

Remote publication processes roughly 124,000 files. It is bounded to four
parallel uploads plus verified reads and durable baseline restoration, so it
can take hours even though local generation is much faster. The protected job
therefore has a six-hour timeout; reservations make an interrupted remote run
resumable without changing its snapshot bytes.

## Sentry prerequisites

Set `SENTRY_DSN` as a Worker secret and GitHub Actions secret only after an
operator has configured an alert and tested it.

This was done on 17 November 2026, with the production `bcd-embed` project
rather than a separate non-production one. The tests did not touch the
deployed Worker: a local Worker with an empty bucket produced a backend error,
and `scripts/notify-sentry.mjs` sent pipeline test events directly. Both
arrived. The test found two defects, since fixed: the Worker's redaction
dropped the `component` and `event` tags that alert rules filter on, and
pipeline events had no title. The project scrubs IP addresses, because Sentry
otherwise stores the address each event was sent from. The deployment page's
"Sentry alerting" section describes the project and its alert.
No DSN is committed. Without it, Worker reporting and pipeline notification are
disabled and say so; neither claims delivery. Worker events have a strict
whitelist and omit request, user, breadcrumb, error-message, stack, and extra
data. Sentry's Cloudflare SDK flushes through `ctx.waitUntil`; this integration
uses the SDK's source-verified 2-second Cloudflare flush bound and reporting
errors never affect serving.

Pipeline failure notifications use the Sentry SDK's envelope endpoint protocol
with only fixed event/status identifiers, a two-second abort signal, and a
fake-transport test. A notification transport failure fails its notification
job; no successful-delivery message is emitted first.
