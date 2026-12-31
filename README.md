# bcd-embed

Embeddable browser compatibility tables backed by live
[`@mdn/browser-compat-data`](https://github.com/mdn/browser-compat-data).

The data pipeline is built and lives on `main`: a contract, a normalizer, a
static artifact generator, a read-only HTTP handler, a Cloudflare Worker adapter,
a private publisher, and the freshness workflows that keep it current with new
BCD releases. The API Worker has been deployed to Cloudflare since 15 November
2026, answers on `https://api.browser-compat.dev`, and serves BCD 8.1.10, behind a Cloudflare rate limiting rule and with Sentry alerting. A test under
sustained load passed on 23 November 2026, so the
[deployment page](./apps/website/src/content/docs/deployment.md#what-is-still-open-before-a-public-launch)
lists nothing still open before a public launch. The web component, `<bcd-compat-table>` in `packages/element`, renders a
table from the API, from a `data` property, or from inline JSON. It publishes to npm
as `@schalkneethling/bcd-embed`, in betas under the `beta` dist-tag until 1.0, and
[Releasing the component](./apps/website/src/content/docs/releasing.md) describes
how a release is staged and approved. The documentation site documents it, starting at
[Getting started](./apps/website/src/content/docs/component/getting-started.mdx).
The design and sequencing decisions live in [`docs/planning`](./docs/planning/).

## Repository layout

The monorepo keeps the contract, normalization pipeline, static artifact
generator, edge adapter, and web component versioned together. Only the web
component publishes to npm; every other workspace sets `private` to `true`. The
implemented workspaces are:

- `packages/schema` — `@bcd-embed/schema`, the canonical Zod schemas, inferred
  TypeScript types, and derived JSON Schema.
- `packages/core` — `@bcd-embed/core`, the pure BCD subtree normalizer.
- `packages/generator` — `@bcd-embed/generator`, which validates the pinned BCD
  data, normalizes every addressable feature with `core`, and writes the static
  JSON artifacts (plus gzip and Brotli variants) to a local directory. It also
  ships a tool that compares two generated trees.
- `packages/server` — `@bcd-embed/server`, a portable, read-only Fetch handler
  that answers API requests from generated artifacts through a small storage
  interface.
- `packages/publisher` — `@bcd-embed/publisher`, a private Node tool that checks
  a candidate artifact tree against a baseline and, only when an operator
  explicitly opts in, uploads it to an R2 bucket and switches the current
  snapshot.
- `packages/element` — `@schalkneethling/bcd-embed`, the `<bcd-compat-table>` web
  component, its optional base stylesheet, its browser and screen reader tests,
  and the examples that the documentation site shows. It is the one published
  package. Its `README.md` is the consumer guide npm shows, and `DEVELOPMENT.md`
  is the maintainers' guide.
- `apps/worker` — `@bcd-embed/worker`, the Cloudflare Worker that runs the
  server handler against an R2 bucket binding and adds edge caching and error
  reporting. It is deployed manually with `pnpm --filter @bcd-embed/worker run
  deploy`, and the endpoint verifier checks it after each deploy.
- `apps/docs` — `@bcd-embed/docs`, the playground that validates a response
  against the contract.
- `apps/website` — `@bcd-embed/website`, the documentation site, built with
  [Starlight](https://starlight.astro.build). Its pages are the Markdown files
  in `apps/website/src/content/docs`. It is deployed manually with
  `pnpm --filter @bcd-embed/website run deploy` and answers on
  [`https://docs.browser-compat.dev`](https://docs.browser-compat.dev).
- `apps/home` — `@bcd-embed/home`, the introduction page for
  [`https://browser-compat.dev`](https://browser-compat.dev), built with
  [Astro](https://astro.build). Its four example tables are built into the page
  from the installed BCD, and one more table loads from the API when it scrolls
  near. It is deployed manually with `pnpm --filter @bcd-embed/home run deploy`
  to that address, under an enforcing Content-Security-Policy. It has been
  deployed since 21 November 2026.

Each package and app has its own README with the details of its behavior.

## Automation

Eleven GitHub Actions workflows live in `.github/workflows/`, and the scripts they
call live in `scripts/`:

- `ci.yml` runs `pnpm check`, a generation check at full BCD volume, and the
  `core` mutation gate on every pull request and push to `main`. A pull request
  that changes only `.github/freshness-approvals.json` runs just the format check
  and approval validation for that file.
- `freshness.yml` handles Dependabot pull requests that update
  `@mdn/browser-compat-data`. It generates artifacts from both the base and the
  candidate, and fails the pull request when the output diff crosses the reviewed
  limits, unless a maintainer approved that exact change in
  `.github/freshness-approvals.json`. To approve one, follow
  [Approving a blocked BCD update](./docs/planning/06-phase5-freshness.md#approving-a-blocked-bcd-update).
  It runs on `pull_request`, with a read-only token and no secrets, because
  GitHub blocks `pull_request_target` in public repositories by default.
- `freshness-followup.yml` runs after `Freshness` finishes. It holds the write
  token and the Sentry secret that `Freshness` does not get. It enables
  auto-merge for a Dependabot pull request that passed both `Freshness` and CI at
  its exact head, and reports a failure to Sentry. Auto-merge is off unless an
  operator turns it on with a repository variable.
- `freshness-backstop.yml` runs on pushes to `main`, weekly, and on manual
  dispatch. It validates `main` and preserves a candidate artifact tree.
  Publishing to R2 only happens on a manual dispatch with `publish` set, behind a
  protected environment, and needs an exact-hash approval whenever the diff gate
  blocks the change, so no automatic publication is configured. [How publication works](./apps/website/src/content/docs/publication.md) explains what
  is uploaded and how to run it.
- `dependabot-worker-types.yml` regenerates
  `apps/worker/worker-configuration.d.ts` on Dependabot pull requests and commits
  it to the pull request's branch, because a Wrangler update can change the
  generated types and fail CI's `wrangler types --check`. The commit starts a CI
  run that someone with write access must approve once. The manual steps for
  when it fails are in [`apps/worker/README.md`](./apps/worker/README.md).
- `dependency-triage.yml` reviews one Dependabot pull request when someone with
  write access comments `dependency-triage review` on it, or starts it from the
  Actions tab. It posts what the update changes and whether that affects this
  project. The review is advisory, and each one can cost money. It sends release
  notes and facts about how this project uses the package to SubQ and Anthropic,
  and Anthropic can also get the files that concern the package, and the names
  of other files that contain a text from the search. The
  [Action's README](https://github.com/schalkneethling/dependency-triage#data-that-leaves-the-repository)
  lists everything that leaves the repository.
- `legacy-cleanup.yml` deletes one folder, `v1/<snapshot>/`, that the publisher
  wrote before the content-addressed layout. It runs only on manual dispatch from
  `main`, behind the protected environment, and counts without deleting unless
  **execute** is checked. [How publication works](./apps/website/src/content/docs/publication.md#folders-left-by-the-old-layout)
  explains it.
- `screen-readers.yml` runs the web component's screen reader tests with
  VoiceOver on macOS and Orca on Linux, on pull requests that change
  `packages/element` or the Phase 1 markup. Its `screen-readers` job is a
  required check: it reports on every pull request, passes when the tests pass
  or were not needed, and fails when they fail. Each run records what the screen
  reader said. The details are in
  [`packages/element/DEVELOPMENT.md`](./packages/element/DEVELOPMENT.md).
- `element-browser.yml` runs the web component's browser tests with axe in
  Chromium, Firefox, and WebKit. It tests when a pull request or a push to
  `main` changes `packages/element`, `packages/schema`, `packages/core`, the
  root `package.json` or `vitest.config.ts`, `pnpm-lock.yaml`,
  `pnpm-workspace.yaml`, or the workflow itself, and always on manual dispatch. Its `element-browser` job is a required check that
  reports on every pull request, like `screen-readers`.
- `pr-triage.yml` runs [pr-triage](https://github.com/schalkneethling/pr-triage)
  on pull requests. It posts one advisory comment that says whether the change
  needs review and whether it needs a person's sign-off. The comment never
  blocks a merge. It needs the `SUBQ_API_KEY` repository secret, and without it
  (Dependabot pull requests never get it) the Action logs a warning and exits
  without failing. It skips bots, forks, and drafts, and never checks out the
  pull request's code. The Action has no release yet, so the workflow pins a
  commit SHA that you update by hand.
- `release.yml` runs on every push to `main`. While changesets are pending it
  opens or updates the Version Packages pull request; after that pull request
  is merged it builds the web component, stages it on npm over OpenID Connect
  with `npm stage publish`, and records a git tag and a draft release. The
  owner approves the staged version with two-factor authentication.
  [Releasing the component](./apps/website/src/content/docs/releasing.md)
  explains it.

The design behind the freshness workflows is in
[`docs/planning/06-phase5-freshness.md`](./docs/planning/06-phase5-freshness.md).

## Planning documents

The design documents in [`docs/planning`](./docs/planning/) are:

- [`00-project-brief.md`](./docs/planning/00-project-brief.md) — the problem,
  goals, and scope.
- [`01-api-contract.md`](./docs/planning/01-api-contract.md) — the v1 API
  contract.
- [`02-api-server-architecture.md`](./docs/planning/02-api-server-architecture.md)
  — the static-serving architecture and the implementation phases.
- [`03-web-component-architecture.md`](./docs/planning/03-web-component-architecture.md)
  — the design of the web component, amended as each part was built.
- [`07-component-phase1-markup.md`](./docs/planning/07-component-phase1-markup.md)
  — the Phase 1 static markup for the table, and the screen reader validation
  that is still pending.

The validation records for the finished phases are:

- [`04-phase3-generator-validation.md`](./docs/planning/04-phase3-generator-validation.md)
  — generator validation and measurements.
- [`05-phase4-server-validation.md`](./docs/planning/05-phase4-server-validation.md)
  — server and endpoint verification.
- [`06-phase5-representations.md`](./docs/planning/06-phase5-representations.md)
  — compressed representations and the artifact manifest.
- [`06-phase5-output-diff.md`](./docs/planning/06-phase5-output-diff.md) — the
  semantic output-diff gate.
- [`06-phase5-freshness.md`](./docs/planning/06-phase5-freshness.md) — freshness
  workflows, publication checkpoint, and observability.
- [`08-incremental-publication.md`](./docs/planning/08-incremental-publication.md)
  — proposal to store each file once by content hash, so a BCD release uploads
  only what changed.
- [`09-custom-domain-and-rate-limits.md`](./docs/planning/09-custom-domain-and-rate-limits.md)
  — proposal to move the API to `api.browser-compat.dev` and protect it with a
  Cloudflare rate limiting rule.

## Contract package

`@bcd-embed/schema` exports the canonical Zod schemas and inferred TypeScript
types from its package root. Standalone JSON Schema Draft 2020-12 documents are
published at these subpaths:

- `@bcd-embed/schema/json-schema/feature-response`
- `@bcd-embed/schema/json-schema/browsers-response`
- `@bcd-embed/schema/json-schema/index-response`
- `@bcd-embed/schema/json-schema/meta-response`
- `@bcd-embed/schema/json-schema/api-error-response`

Regenerate the committed documents with
`pnpm --filter @bcd-embed/schema generate:json-schema`. Package tests fail when
the committed documents differ from the canonical Zod definitions. JSON Schema
validates the portable structural contract; relational invariants that JSON
Schema cannot express, such as summary projection and response-wide target
coverage, are documented in the schema `$comment` and enforced by Zod.

The `@bcd-embed/schema/fixtures/v1` subpath publishes the adversarial normalized
golden response, its named-case catalog, and exact source fragments extracted
from `@mdn/browser-compat-data@8.1.3`. These fragments are a frozen snapshot:
automatic BCD updates do not change them, and tests check the snapshot against
its own recorded source rather than the installed BCD. See the
[schema README](packages/schema/README.md) to regenerate them deliberately.

## Core package

`@bcd-embed/core` exports `normalizeFeatureSubtree`, the framework-free,
side-effect-free transform from one addressable BCD subtree plus BCD browser
metadata to normalized `features` and the exact referenced support-target
metadata. It performs no I/O and does not add timestamps, source identity, or a
response envelope; those remain generator responsibilities. Normalization
failures throw `BcdNormalizationError` with the failing BCD key.

## Development

Requirements:

- Node.js 24 or newer. CI runs 26.13.0, so that is the tested version.
- pnpm 11.24.0, managed through Corepack

Install dependencies and run the complete repository check:

```sh
corepack enable
pnpm install
pnpm exec playwright install --only-shell chromium
pnpm check
```

`pnpm check` runs a Chromium browser project through Vitest, so Chromium's
headless shell must be installed once, and again after the Playwright version
changes.

Useful commands:

```sh
pnpm dev              # Run the contract playground
pnpm dev:website      # Run the documentation site
pnpm dev:home         # Run the introduction page
pnpm fixtures:report  # Summarize the v1 golden fixture corpus
pnpm format           # Format the repository
pnpm lint             # Run JavaScript/TypeScript and CSS linting
pnpm typecheck        # Type-check every implemented workspace
pnpm test             # Run the test suite
pnpm build            # Build every implemented workspace
```

Validate a normalized response from a file with both the canonical Zod schema
and the corresponding published JSON Schema:

```sh
pnpm schema:validate --kind feature-response response.json
```

The accepted kinds are `feature-response`, `browsers-response`,
`index-response`, `meta-response`, and `api-error-response`. Use `-` or omit the
file to read JSON from standard input. The fixture report also supports
`--json` for machine-readable output.

## Tooling

[Vite+](https://viteplus.dev/) owns linting, formatting, and testing, configured in
`vite.config.ts` and `vitest.config.ts`. [Calavera](https://calavera.schalkneethling.com/)
owns the EditorConfig and Stylelint policy. Its repeatable recipe is stored in
`calavera.config.json`. Preview a tooling update before applying it:

```sh
pnpm dlx create-project-calavera apply --dry-run
pnpm dlx create-project-calavera apply
```

Package and application builds use Vite; tests use Vitest. The documentation
site builds with Astro.

## License

[MIT](./LICENSE)
