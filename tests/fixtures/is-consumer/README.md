# Owned current consumer recipe

This fixture proves the supported sessions package surface against the selected
current framework versions. It does not start a server, worker, browser, graph,
provider or container. S1b runtime behavior and package peer ranges are unchanged.

Run `scripts/prepare-is-consumer.mjs` using Node **24.22.0** with npm **11.19.1**
next to that Node executable. `assembly.json` records exact proof pins, the five
local package names/versions, and the explicitly permitted `rrule@2.8.1`
supplement. The recipe uses that npm installation's bundled `semver`,
`npm-package-arg`, `tar` and `cacache` APIs; their actual
versions and paths are recorded in generated provenance. It never solves or
substitutes package versions, accesses registry credentials, or enables network.

## Inputs

Supply an operator-owned JSON manifest outside the repository. Paths are relative
to that manifest or absolute operator arguments; no workstation paths belong in
committed metadata. Include exactly five `artifacts` entries:

```json
{
  "schema": 1,
  "artifacts": [
    {
      "name": "@linked.cm/sessions",
      "version": "0.1.0",
      "archive": "artifacts/sessions.tgz",
      "sha256": "<64 lowercase hex characters>",
      "source": "checkouts/sessions",
      "revision": "<40 lowercase hex Git commit>",
      "build": "fresh-current-assembly"
    }
  ],
  "supplementary": [
    {
      "name": "rrule",
      "version": "2.8.1",
      "archive": "artifacts/rrule-2.8.1.tgz",
      "sha256": "413eb68b4de739fedc950be14d5fb48fd588d5f62cd4d3e4e90edc8172cc300b",
      "integrity": "sha512-hM3dHSBMeaJ0Ktp7W38BJZ7O1zOgaFEsn41PDk+yHoEtfLV+PoJt9E9xAlZiWgf/iqEqionN0ebHFZIDAp+iGw==",
      "resolved": "https://registry.npmjs.org/rrule/-/rrule-2.8.1.tgz"
    }
  ]
}
```

Add equivalent entries for `@linked.cm/notifications`, `@linked.cm/sessions-ont`,
`@linked.cm/notifications-ont` (all 0.1.0) and `@linked.cm/calendar` (0.1.1).
Calendar alone must use `build: "existing-calendar-build"`. S/N/SO/NO packed
source must equal the entire Git source tree at the stated commit, and every
local package manifest must equal its Git version. Calendar's published archive
omits source: its Git source hashes, package manifest and archive/file hashes are
recorded separately; **Calendar archive-to-source/build equality is not proved**.
No package is fetched, rebuilt upstream, or silently updated by this recipe.

`rrule` was absent from the original frozen CN installation/lock even though
Calendar's recurrence module imports it. The supplement has independent official
registry/archive provenance and reuses the compatible already-frozen `tslib`.
It is not attributed to the CN snapshot. Supplementary inputs are optional only
when the supplied frozen lock/install already contains the required package.
Any additional missing required dependency stops preparation with its name.

## Trust and conventional path policy

Inputs must be trusted dependency artifacts/installations approved by the operator.
The finite path exclusion is **not a universal secret-content/DLP scanner**: it does
not inspect source strings, arbitrary configuration formats or innocently named
files for credential values. Conventional components such as `.netrc`, `_netrc`,
`.authinfo`, `.aws`, `.ssh`, `.gnupg`, `.kube`, `.docker`, `.azure`, `.npmrc`, `.env`/`.env.*`,
Git credential/config files, cloud CLI config directories and standard private SSH
key basenames are refused at any nesting depth. Ordinary `src/credentials.ts`,
public certificates and `fixtures/id_ed25519.pub` outside forbidden directories
remain valid.

Path comparison uses Unicode NFKC, lowercase and trailing dot/space removal on each
component, without rewriting the filesystem path. Filesystem/snapshot validation
runs before reading or hashing the forbidden file payload. Archive containers must
be read/integrity-checked to list their headers; member paths are admitted before
extraction or copying the container into an owned archive/cache location. Local
packs retain their strict `package/` root and type rules. Registry archives retain
npm's root/extraction semantics (including DefinitelyTyped roots); harmless `.`
and repeated-separator spellings are collapsed for member-path admission, while
absolute/traversal/backslash paths remain refused. npm performs registry extraction.

## Two explicit stages

The following argument placeholders refer to existing inputs and **new** output
paths. Existing output paths, input/output overlap, symlink package trees, unsafe
local archive members, conventional credential/configuration paths and inconsistent
hashes or versions are rejected. A snapshot is specific to the recorded OS/CPU, Node/npm,
local archives and frozen lock/install; regenerate and review it for another
platform or a changed cleaned-N input.

```sh
node scripts/prepare-is-consumer.mjs snapshot \
  --install <frozen-real-node_modules> \
  --lock <frozen-package-lock.json> \
  --artifacts <input-manifest.json> \
  --out <new-snapshot.json>
```

Capture the printed snapshot SHA256 independently. A supplied digest detects
change against that approved snapshot; it is not authentication of an arbitrary
untrusted install. Snapshot creation selects existing dependency/peer locations
and validates actual versions against the frozen lock using npm's parsers. It
records all selected file hashes and one root Core/LinkedReact/React/ReactDOM.
No owner root, environment file, npm configuration, Git metadata, arbitrary cache,
or unselected workspace is copied.

Default preparation uses only exact integrity blobs from the supplied cache:

```sh
node scripts/prepare-is-consumer.mjs prepare \
  --snapshot <snapshot.json> --snapshot-sha256 <approved-sha256> \
  --artifacts <input-manifest.json> --cache <read-only-npm-cache> \
  --out <new-owned-consumer>
```

Only selected integrity-addressed cache blobs are read into a new owned cache via
npm's bundled cacache API. `npm ci --offline --ignore-scripts --no-audit --no-fund`
uses that new cache and blank owned user/global npm configuration. It never writes
to the supplied cache. Missing blobs fail with exact package/version/integrity;
there is no automatic network or frozen-copy fallback. Lifecycle scripts stay
disabled; if an installed native tool is unusable, its actual build/import gate
fails rather than enabling scripts or fetching another binary.

The operator may explicitly choose the accepted frozen-install fallback:

```sh
node scripts/prepare-is-consumer.mjs prepare \
  --snapshot <snapshot.json> --snapshot-sha256 <approved-sha256> \
  --artifacts <input-manifest.json> --mode frozen \
  --install <frozen-real-node_modules> --out <different-new-owned-consumer>
```

Frozen mode rechecks and copies only the selected package files into real owned
package directories. It does not copy `.bin` links or invoke lifecycle scripts;
tools run by their exact installed executable paths. The five local archives and
explicit supplement are validated and unpacked with npm's tar library. Every
copied registry package matches its sealed file tree. npm itself checks the
generated relative-artifact lock with an offline dry run. Reachable optional lock
records remain pinned even when absent from the frozen install. Required roots,
dependencies and nonoptional peers cannot be reclassified as optional. npm may
install a different optional inventory; generated evidence records actual presence
and paths rather than claiming identical optional trees between modes. A new sessions build
from the archive's exact Git configurations must match the archive's complete
emitted output. The recipe never builds into the supplied source checkout.

Failures remove only the newly created output bearing this invocation's ownership
token. Preflight scratch directories are always similarly owned. Optional
`--keep-failed true` preserves a failed owned output for diagnosis; rerun into a
new path. The tool never cleans or replaces an existing directory.

## Evidence and handoff

The new consumer retains its generated `package-lock.json`, copied local archives,
new `build/lib`, and `evidence/provenance.json`, npm lock check, typed consumer,
import/construction guards, browser bundle metadata, physical package resolutions,
Calendar recurrence probes and source/emitted closure results. Thirteen supported
exports are checked separately as packed, freshly built, and development bundles.
The root/client browser bundles must not reach sessions' private backend. Calendar
uses its actual published root with a normal CSS-aware bundle; recurrence controls
exercise its real API, without claiming rendered browser behavior.

Initial handoff uses the reviewed sessions archive compiled against notifications
commit `88312a0ec279ced69a6a557aa25a67e666994e7f`. IS-N can consume that exact archive.
After a separately reviewed N cleanup, supply its new archive/hash/Git revision,
create a new sealed snapshot and prepare a new consumer. The recipe deliberately
records any still-exported transitional N runtime constructors; current eager
legacy reachability remains an IS-N/S2 follow-up, not a clean transitive claim.

Run the small paired recipe controls with:

```sh
node --test tests/is-consumer-recipe.test.mjs
```

Actual authentication, retained HTTP authority, Fuseki routing, browser streams,
provider calls, supervisor/process exclusivity and live sending remain S2/IC gates.
