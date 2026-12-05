#!/usr/bin/env node
/** Owned frozen consumer recipe. No network mode, lifecycle scripts, or input mutation. */
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
const here = path.dirname(fileURLToPath(import.meta.url));
export const specification = JSON.parse(
  fs.readFileSync(
    path.join(here, "../tests/fixtures/is-consumer/assembly.json"),
    "utf8",
  ),
);
const hash = (value) => createHash("sha256").update(value).digest("hex");
const json = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const fail = (code, detail) => {
  throw new Error(`${code}: ${detail}`);
};
export function safeRelative(value) {
  if (
    typeof value !== "string" ||
    !value ||
    value.includes("\\") ||
    value.includes("\0") ||
    path.posix.isAbsolute(value) ||
    value.split("/").some((part) => !part || part === "." || part === "..")
  )
    fail("unsafe-path", String(value));
  return value;
}
// A finite conventional-path exclusion for trusted dependency inputs, not content DLP.
// Compare portable spellings without rewriting the path used for filesystem access.
const forbiddenComponents = new Set([
  ".git",
  ".hg",
  ".svn",
  ".gitconfig",
  ".git-credentials",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".pypirc",
  ".npm",
  ".cache",
  ".env",
  ".netrc",
  "_netrc",
  ".authinfo",
  ".authinfo.gpg",
  ".aws",
  ".ssh",
  ".gnupg",
  ".kube",
  ".docker",
  ".azure",
  ".boto",
  ".s3cfg",
  ".vault-token",
  ".terraformrc",
  ".terraform.d",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "id_xmss",
  "id_ecdsa_sk",
  "id_ed25519_sk",
  "application_default_credentials.json",
]);
const forbiddenConfigDirectories = new Set([
  "gcloud",
  "gh",
  "rclone",
  "aws",
  "azure",
]);
export function allowedPackagePath(value) {
  safeRelative(value);
  const parts = value.split("/").map((part) =>
    part
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[ .]+$/u, ""),
  );
  if (
    parts.some(
      (part, index) =>
        forbiddenComponents.has(part) ||
        part.startsWith(".env.") ||
        (index > 0 &&
          parts[index - 1] === ".config" &&
          forbiddenConfigDirectories.has(part)),
    )
  )
    fail("owner-config-forbidden", value);
  return value;
}
export function inside(parent, child) {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (!relative.startsWith(".." + path.sep) &&
      relative !== ".." &&
      !path.isAbsolute(relative))
  );
}
export function newOutput(value, inputs = []) {
  const absolute = path.resolve(value),
    parent = fs.realpathSync(path.dirname(absolute)),
    target = path.join(parent, path.basename(absolute));
  if (
    fs.existsSync(target) ||
    [".git", "node_modules"].some((part) =>
      target.split(path.sep).includes(part),
    )
  )
    fail("output-not-new-owned-path", target);
  for (const input of inputs) {
    const real = fs.realpathSync(input);
    if (inside(real, target) || inside(target, real))
      fail("output-overlaps-input", target);
  }
  return target;
}
function actualDirectory(value) {
  const absolute = path.resolve(value),
    real = fs.realpathSync(absolute);
  if (real !== absolute || !fs.lstatSync(real).isDirectory())
    fail("directory-must-be-real", absolute);
  return real;
}
function installDirectory(value) {
  const directory = actualDirectory(value);
  if (path.basename(directory) !== "node_modules")
    fail("install-path", "supply the real node_modules directory");
  return directory;
}
export function toolchain() {
  if (process.versions.node !== specification.node)
    fail(
      "node-version",
      `expected ${specification.node}; got ${process.versions.node}`,
    );
  const cli = fs.realpathSync(path.join(path.dirname(process.execPath), "npm")),
    require = createRequire(cli),
    npm = json(path.resolve(path.dirname(cli), "../package.json"));
  if (npm.name !== "npm" || npm.version !== specification.npm)
    fail("npm-version", `expected ${specification.npm}; got ${npm.version}`);
  const provenance = {
    cli,
    npm: specification.npm,
    libraries: Object.fromEntries(
      ["semver", "npm-package-arg", "tar", "cacache"].map((name) => {
        const main = require.resolve(name);
        let dir = path.dirname(main),
          metadata;
        for (;;) {
          const file = path.join(dir, "package.json");
          if (fs.existsSync(file)) {
            const candidate = json(file);
            if (
              candidate.name === name &&
              typeof candidate.version === "string"
            ) {
              metadata = candidate;
              break;
            }
          }
          const parent = path.dirname(dir);
          if (parent === dir) fail("npm-library-provenance", name);
          dir = parent;
        }
        return [name, { version: metadata.version, path: dir }];
      }),
    ),
  };
  return {
    cli,
    provenance,
    semver: require("semver"),
    npa: require("npm-package-arg"),
    tar: require("tar"),
    cacache: require("cacache"),
  };
}
function command(program, args, options = {}) {
  const result = spawnSync(program, args, {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    ...options,
  });
  if (result.error || result.status !== 0)
    fail(
      "command-failed",
      `${path.basename(program)} ${args[0] ?? ""}: ${result.error?.message ?? result.stdout + result.stderr}`,
    );
  return result.stdout.trim();
}
export function packageFiles(directory) {
  const result = {};
  function visit(dir, prefix = "") {
    for (const entry of fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      // Nested packages are independently selected and verified against the lock.
      if (entry.name === "node_modules") continue;
      const relative = allowedPackagePath(prefix + entry.name),
        file = path.join(dir, entry.name),
        stat = fs.lstatSync(file);
      if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory()))
        fail("package-special-file", relative);
      if (stat.isDirectory()) visit(file, relative + "/");
      else
        result[relative] = {
          sha256: hash(fs.readFileSync(file)),
          size: stat.size,
          mode: stat.mode & 0o777,
        };
    }
  }
  visit(directory);
  return result;
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function checkedFile(root, relative) {
  safeRelative(relative);
  let current = root;
  for (const part of relative.split("/")) {
    current = path.join(current, part);
    if (fs.lstatSync(current).isSymbolicLink()) fail("input-symlink", relative);
  }
  return current;
}
function modulePath(value) {
  safeRelative(value);
  const parts = value.split("/");
  let i = 0;
  while (i < parts.length) {
    if (parts[i++] !== "node_modules") fail("invalid-package-location", value);
    if (parts[i]?.startsWith("@")) i += 2;
    else i++;
  }
  if (i !== parts.length) fail("invalid-package-location", value);
  return value;
}
function logicalName(location) {
  const parts = location.split("/");
  return parts.at(-2)?.startsWith("@")
    ? parts.slice(-2).join("/")
    : parts.at(-1);
}
function dependencyLocation(packages, from, name) {
  let base = from;
  while (base) {
    const key = base + "/node_modules/" + name;
    if (packages[key]) return key;
    base = path.posix.dirname(base);
    if (base === ".") break;
  }
  const root = "node_modules/" + name;
  return packages[root] ? root : undefined;
}
function matchDependency(tools, name, range, metadata) {
  const spec = tools.npa.resolve(name, range),
    selected = spec.type === "alias" ? spec.subSpec : spec;
  if (
    !["range", "version", "tag"].includes(selected.type) ||
    selected.type === "tag"
  )
    fail("unfrozen-dependency", `${name}@${range}`);
  if (
    metadata.name !== selected.name ||
    !tools.semver.satisfies(metadata.version, selected.fetchSpec, {
      includePrerelease: true,
    })
  )
    fail(
      "dependency-version",
      `${name}@${range}; installed ${metadata.name}@${metadata.version}`,
    );
}
function registryEntry(entry, name) {
  if (
    !entry ||
    entry.link ||
    typeof entry.version !== "string" ||
    !/^sha512-[A-Za-z0-9+/]+=*$/.test(entry.integrity ?? "")
  )
    fail("missing-frozen-lock-entry", name);
  const url = new URL(entry.resolved);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    fail("unsafe-registry-reference", name);
}
export async function inspectArchive(input, tools, { registry = false } = {}) {
  const seen = new Set(),
    entries = [];
  let refusal;
  const options = {
    strict: true,
    onentry(entry) {
      try {
        const raw = entry.path.replace(/\/$/, "");
        if (registry) {
          // npm owns registry archive roots/extraction (e.g. DefinitelyTyped roots).
          // Admit only conventional-path-safe member names before caching bytes.
          if (path.posix.isAbsolute(raw)) fail("unsafe-path", raw);
          const listed = raw
            .split("/")
            .filter((part) => part !== "." && part !== "")
            .join("/");
          if (!listed && entry.type === "Directory") return;
          allowedPackagePath(listed);
          entries.push({ relative: raw, type: entry.type, size: entry.size });
          return;
        }
        if (raw === "package" && entry.type === "Directory") return;
        if (!raw.startsWith("package/")) fail("archive-root", raw);
        const relative = allowedPackagePath(raw.slice(8));
        if (relative.split("/").includes("node_modules"))
          fail("bundled-package-not-supported", relative);
        if (!["File", "Directory"].includes(entry.type) || seen.has(relative))
          fail("archive-special-or-duplicate", relative);
        if (!Number.isSafeInteger(entry.size) || entry.size < 0)
          fail("archive-size", relative);
        seen.add(relative);
        entries.push({ relative, type: entry.type, size: entry.size });
      } catch (error) {
        refusal ??= error;
      }
    },
  };
  if (Buffer.isBuffer(input)) {
    const parser = tools.tar.t(options);
    await new Promise((resolve, reject) => {
      parser.on("error", reject);
      parser.on("end", resolve);
      parser.end(input);
    });
  } else await tools.tar.t({ ...options, file: input });
  if (refusal) throw refusal;
  return entries;
}
async function extractArchive(file, directory, tools) {
  await inspectArchive(file, tools);
  fs.mkdirSync(directory, { recursive: true });
  await tools.tar.x({
    file,
    cwd: directory,
    strip: 1,
    strict: true,
    preservePaths: false,
    noMtime: true,
  });
}
function sourceTree(source, revision) {
  if (!/^[a-f0-9]{40}$/.test(revision)) fail("source-revision", revision);
  command("git", ["cat-file", "-e", revision + "^{commit}"], { cwd: source });
  const paths = command(
    "git",
    ["ls-tree", "-r", "--name-only", revision, "--", "src"],
    { cwd: source },
  )
    .split("\n")
    .filter(Boolean);
  const files = {};
  for (const name of paths) {
    allowedPackagePath(name);
    const data = spawnSync("git", ["show", revision + ":" + name], {
      cwd: source,
      maxBuffer: 32 * 1024 * 1024,
    });
    if (data.status !== 0) fail("source-file", name);
    files[name] = hash(data.stdout);
  }
  return files;
}
async function artifactsFrom(file, scratch, tools) {
  const input = json(file);
  if (
    input.schema !== 1 ||
    !Array.isArray(input.artifacts) ||
    input.artifacts.length !== 5
  )
    fail("artifact-manifest", "five explicit package inputs required");
  const artifacts = {},
    inputs = [file];
  for (const value of input.artifacts) {
    if (
      !Object.hasOwn(specification.artifacts, value.name) ||
      artifacts[value.name] ||
      value.version !== specification.artifacts[value.name] ||
      !/^([a-f0-9]{64})$/.test(value.sha256)
    )
      fail("artifact-identity", String(value.name));
    const archive = fs.realpathSync(
        path.resolve(path.dirname(file), value.archive),
      ),
      source = actualDirectory(path.resolve(path.dirname(file), value.source));
    inputs.push(archive, source);
    if (hash(fs.readFileSync(archive)) !== value.sha256)
      fail("artifact-hash", value.name);
    const calendar = value.name === "@linked.cm/calendar";
    if (
      value.build !==
      (calendar ? "existing-calendar-build" : "fresh-current-assembly")
    )
      fail("artifact-build-label", value.name);
    const target = path.join(scratch, value.name.replaceAll("/", "-"));
    // Extract an owned byte snapshot, never a mutable external archive path.
    const ownedArchive = target + ".tgz",
      bytes = fs.readFileSync(archive);
    if (hash(bytes) !== value.sha256) fail("artifact-changed", value.name);
    await inspectArchive(bytes, tools);
    fs.writeFileSync(ownedArchive, bytes, { flag: "wx" });
    await extractArchive(ownedArchive, target, tools);
    const metadata = json(target + "/package.json");
    if (metadata.name !== value.name || metadata.version !== value.version)
      fail("artifact-package-json", value.name);
    const expected = sourceTree(source, value.revision),
      packed = {};
    for (const [relative, entry] of Object.entries(packageFiles(target)))
      if (relative.startsWith("src/")) packed[relative] = entry.sha256;
    if (calendar) {
      for (const [name, digest] of Object.entries(packed))
        if (expected[name] !== digest)
          fail("artifact-source-mismatch", value.name);
    } else if (
      !same(Object.entries(expected).sort(), Object.entries(packed).sort())
    )
      fail("artifact-source-mismatch", value.name);
    const sourcePackage = jsonFromGit(source, value.revision, "package.json");
    if (!same(metadata, sourcePackage))
      fail("artifact-package-source-mismatch", value.name);
    artifacts[value.name] = {
      ...value,
      archive,
      source,
      sourceHead: command("git", ["rev-parse", "HEAD"], { cwd: source }),
      sourceFiles: expected,
      sourceEquality: calendar
        ? "existing-calendar-build; published archive omits src; archive-to-source/build equality NOT proved"
        : "packed src equals recorded Git revision",
      metadata,
      files: packageFiles(target),
    };
  }
  const supplementary = {};
  if (input.supplementary !== undefined && !Array.isArray(input.supplementary))
    fail("supplementary-manifest", "array required");
  for (const value of input.supplementary ?? []) {
    if (
      specification.supplementary[value.name] !== value.version ||
      supplementary[value.name]
    )
      fail("supplementary-identity", String(value.name));
    const archive = fs.realpathSync(
        path.resolve(path.dirname(file), value.archive),
      ),
      bytes = fs.readFileSync(archive);
    if (
      hash(bytes) !== value.sha256 ||
      "sha512-" + createHash("sha512").update(bytes).digest("base64") !==
        value.integrity
    )
      fail("supplementary-integrity", value.name);
    if (
      value.resolved !==
      `https://registry.npmjs.org/${value.name}/-/${value.name}-${value.version}.tgz`
    )
      fail("supplementary-registry", value.name);
    const target = path.join(scratch, "supplementary-" + value.name),
      ownedArchive = target + ".tgz";
    await inspectArchive(bytes, tools);
    fs.writeFileSync(ownedArchive, bytes, { flag: "wx" });
    await extractArchive(ownedArchive, target, tools);
    const metadata = json(target + "/package.json");
    if (metadata.name !== value.name || metadata.version !== value.version)
      fail("supplementary-version", value.name);
    supplementary[value.name] = {
      ...value,
      archive,
      metadata,
      files: packageFiles(target),
      target,
    };
    inputs.push(archive);
  }
  return { artifacts, supplementary, inputs };
}
function jsonFromGit(source, revision, file) {
  return JSON.parse(
    command("git", ["show", revision + ":" + file], { cwd: source }),
  );
}
function tempOwned(parent, prefix) {
  const directory = fs.mkdtempSync(path.join(parent, prefix)),
    token = randomUUID();
  fs.writeFileSync(
    directory + "/.is-consumer-owner.json",
    JSON.stringify({ token, directory }),
  );
  return { directory, token };
}
export function removeOwned(directory, token) {
  const stat = fs.lstatSync(directory);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    fs.realpathSync(directory) !== directory
  )
    fail("cleanup-refused", directory);
  const owner = json(directory + "/.is-consumer-owner.json");
  if (owner.token !== token || owner.directory !== directory)
    fail("cleanup-refused", directory);
  fs.rmSync(directory, { recursive: true });
}
// Required paths outrank optional reachability, including when npm's source lock
// labels a package optional for a different application root.
export function requiredLocations(value) {
  const required = new Set(),
    local = new Set();
  function dependencies(from, metadata) {
    for (const [name] of Object.entries({
      ...metadata.dependencies,
      ...metadata.peerDependencies,
    })) {
      if (Object.hasOwn(metadata.optionalDependencies ?? {}, name)) continue;
      if (
        !Object.hasOwn(metadata.dependencies ?? {}, name) &&
        metadata.peerDependenciesMeta?.[name]?.optional
      )
        continue;
      if (value.artifacts[name]) {
        artifact(name);
        continue;
      }
      const target = dependencyLocation(value.packages, from, name);
      if (!target) fail("missing-required-dependency", from + ": " + name);
      visit(target);
    }
  }
  function artifact(name) {
    if (local.has(name)) return;
    local.add(name);
    dependencies("node_modules/" + name, value.artifacts[name].metadata);
  }
  function visit(location) {
    if (required.has(location)) return;
    const pkg = value.packages[location];
    if (!pkg) fail("missing-required-package", location);
    required.add(location);
    dependencies(location, pkg.metadata);
  }
  for (const name of Object.keys(specification.pins))
    visit("node_modules/" + name);
  for (const name of Object.keys(specification.artifacts)) artifact(name);
  return required;
}
export async function snapshot(options) {
  const started = performance.now(),
    tools = toolchain(),
    install = installDirectory(options.install),
    lockFile = fs.realpathSync(options.lock),
    artifactFile = fs.realpathSync(options.artifacts),
    output = newOutput(options.out, [install, lockFile, artifactFile]);
  const scratch = tempOwned(path.dirname(output), ".is-snapshot-");
  try {
    const { artifacts, supplementary, inputs } = await artifactsFrom(
      artifactFile,
      scratch.directory,
      tools,
    );
    newOutput(output, [install, lockFile, ...inputs]);
    const lock = json(lockFile);
    if (lock.lockfileVersion !== 3 || !lock.packages)
      fail("lock-format", "npm lockfileVersion3 required");
    const packages = {},
      optionalLock = {};
    function retainOptional(from, name) {
      const location = dependencyLocation(lock.packages, from, name),
        entry = lock.packages[location];
      registryEntry(entry, name);
      if (!entry.optional) fail("missing-optional-package", name);
      const bundled = new Set(entry.bundleDependencies ?? []);
      if (optionalLock[location]) return;
      optionalLock[location] = entry;
      for (const dependency of Object.keys({
        ...entry.dependencies,
        ...entry.optionalDependencies,
      })) {
        if (!bundled.has(dependency)) {
          const target = dependencyLocation(
            lock.packages,
            location,
            dependency,
          );
          if (
            target &&
            fs.existsSync(
              path.join(path.dirname(install), target, "package.json"),
            )
          )
            visit(target);
          else retainOptional(location, dependency);
        }
      }
      for (const [nested, record] of Object.entries(lock.packages))
        if (nested.startsWith(location + "/node_modules/")) {
          if (
            !record.inBundle ||
            !record.optional ||
            record.link ||
            record.resolved ||
            record.integrity
          )
            fail("unsupported-bundled-lock-entry", nested);
          modulePath(nested);
          optionalLock[nested] = record;
        }
    }
    function visit(location) {
      modulePath(location);
      if (packages[location]) return;
      const supplement = supplementary[logicalName(location)],
        extra =
          supplement && location === "node_modules/" + supplement.name
            ? supplement
            : undefined;
      const entry = extra
        ? {
            version: extra.version,
            integrity: extra.integrity,
            resolved: extra.resolved,
            dependencies: extra.metadata.dependencies,
          }
        : lock.packages[location];
      registryEntry(entry, location);
      if (
        !extra &&
        !fs.existsSync(
          path.join(path.dirname(install), location, "package.json"),
        )
      )
        fail("missing-frozen-package", location);
      const directory =
          extra?.target ?? checkedFile(path.dirname(install), location),
        metadata = json(directory + "/package.json");
      const expectedName = entry.name ?? logicalName(location);
      if (metadata.name !== expectedName || metadata.version !== entry.version)
        fail(
          "frozen-package-version",
          `${location}: ${metadata.name}@${metadata.version}; expected ${expectedName}@${entry.version}`,
        );
      const files = packageFiles(directory);
      packages[location] = {
        origin: extra ? "supplementary" : "frozen-install",
        name: metadata.name,
        version: metadata.version,
        metadata,
        lock: entry,
        files,
        treeSha256: hash(JSON.stringify(files)),
      };
      const dependencies = {
        ...metadata.dependencies,
        ...metadata.optionalDependencies,
        ...metadata.peerDependencies,
      };
      for (const [name, range] of Object.entries(dependencies)) {
        if (artifacts[name]) {
          matchDependency(tools, name, range, artifacts[name].metadata);
          continue;
        }
        if (supplementary[name]) {
          matchDependency(tools, name, range, supplementary[name].metadata);
          visit("node_modules/" + name);
          continue;
        }
        let base = directory,
          target;
        while (inside(install, base)) {
          const candidate = path.join(base, "node_modules", name);
          if (fs.existsSync(candidate + "/package.json")) {
            target = candidate;
            break;
          }
          base = path.dirname(base);
        }
        target ??= path.join(install, name);
        if (!fs.existsSync(target + "/package.json")) {
          if (name in (metadata.optionalDependencies ?? {})) {
            retainOptional(location, name);
            continue;
          }
          if (metadata.peerDependenciesMeta?.[name]?.optional) continue;
          fail("missing-dependency", `${metadata.name}: ${name}@${range}`);
        }
        matchDependency(tools, name, range, json(target + "/package.json"));
        visit(
          path
            .relative(path.dirname(install), target)
            .split(path.sep)
            .join("/"),
        );
      }
    }
    for (const [name, version] of Object.entries(specification.pins)) {
      visit("node_modules/" + name);
      if (packages["node_modules/" + name].version !== version)
        fail("pin-version", name);
    }
    for (const artifact of Object.values(artifacts))
      for (const [name, range] of Object.entries({
        ...artifact.metadata.dependencies,
        ...artifact.metadata.peerDependencies,
      })) {
        if (artifacts[name])
          matchDependency(tools, name, range, artifacts[name].metadata);
        else {
          visit("node_modules/" + name);
          matchDependency(
            tools,
            name,
            range,
            packages["node_modules/" + name].metadata,
          );
        }
      }
    for (const name of specification.singletons) {
      const matching = Object.entries(packages).filter(
        ([, value]) => value.name === name,
      );
      if (matching.length !== 1 || matching[0][0] !== "node_modules/" + name)
        fail("duplicate-singleton", name);
    }
    for (const location of Object.keys(packages)) delete optionalLock[location];
    const value = {
      schema: 1,
      node: specification.node,
      npm: specification.npm,
      platform: process.platform,
      arch: process.arch,
      lockSha256: hash(fs.readFileSync(lockFile)),
      artifacts,
      supplementary: Object.fromEntries(
        Object.entries(supplementary).map(([name, { target, ...entry }]) => [
          name,
          entry,
        ]),
      ),
      optionalLock,
      packages,
    };
    const required = requiredLocations(value);
    for (const [location, pkg] of Object.entries(packages))
      pkg.required = required.has(location);
    fs.writeFileSync(output, JSON.stringify(value, null, 2) + "\n", {
      flag: "wx",
    });
    return {
      snapshot: output,
      sha256: hash(fs.readFileSync(output)),
      packages: Object.keys(packages).length,
      optionalLockRecords: Object.keys(optionalLock).length,
      seconds: Number(((performance.now() - started) / 1000).toFixed(3)),
    };
  } finally {
    removeOwned(scratch.directory, scratch.token);
  }
}
export function validateSnapshot(value, tools) {
  if (
    value.schema !== 1 ||
    value.node !== specification.node ||
    value.npm !== specification.npm ||
    value.platform !== process.platform ||
    value.arch !== process.arch
  )
    fail(
      "snapshot-platform-toolchain",
      "generate an explicit snapshot for this exact platform/toolchain",
    );
  if (!value.packages || !value.artifacts)
    fail("snapshot-schema", "packages/artifacts required");
  for (const [name, version] of Object.entries(specification.pins))
    if (value.packages["node_modules/" + name]?.version !== version)
      fail("pin-version", name);
  for (const [name, version] of Object.entries(specification.artifacts))
    if (value.artifacts[name]?.version !== version)
      fail("artifact-version", name);
  if (Object.keys(value.artifacts).length !== 5)
    fail("artifact-count", "exactly five");
  for (const [location, entry] of Object.entries(value.optionalLock ?? {})) {
    modulePath(location);
    if (value.packages[location] || !entry.optional || entry.link)
      fail("optional-lock-entry", location);
    if (entry.inBundle) {
      const parent = location.slice(0, location.lastIndexOf("/node_modules/"));
      if (
        !value.optionalLock[parent]?.bundleDependencies?.includes(
          logicalName(location),
        ) ||
        entry.resolved ||
        entry.integrity
      )
        fail("optional-bundled-lock", location);
      continue;
    }
    registryEntry(entry, location);
  }
  const optionalReachable = new Set(),
    allLocations = { ...value.optionalLock, ...value.packages };
  function optionalEdge(from, name, range) {
    const target = dependencyLocation(allLocations, from, name);
    if (!target) fail("missing-optional-lock-entry", from + ": " + name);
    const installed = value.packages[target],
      record = value.optionalLock?.[target];
    matchDependency(
      tools,
      name,
      range,
      installed?.metadata ?? {
        name: record.name ?? logicalName(target),
        version: record.version,
      },
    );
    if (installed || optionalReachable.has(target)) return;
    optionalReachable.add(target);
    for (const [child, version] of Object.entries({
      ...record.dependencies,
      ...record.optionalDependencies,
    }))
      optionalEdge(target, child, version);
  }
  for (const [location, pkg] of Object.entries(value.packages))
    for (const [name, range] of Object.entries(
      pkg.metadata.optionalDependencies ?? {},
    ))
      optionalEdge(location, name, range);
  for (const location of Object.keys(value.optionalLock ?? {}))
    if (!optionalReachable.has(location))
      fail("unreachable-optional-lock-entry", location);
  const required = requiredLocations(value);
  for (const [location, pkg] of Object.entries(value.packages))
    if (pkg.required !== required.has(location))
      fail("snapshot-required-reachability", location);
  for (const [location, pkg] of Object.entries(value.packages)) {
    modulePath(location);
    registryEntry(pkg.lock, location);
    if (
      pkg.origin === "supplementary" &&
      (location !== "node_modules/" + pkg.name ||
        specification.supplementary[pkg.name] !== pkg.version ||
        value.supplementary?.[pkg.name]?.integrity !== pkg.lock.integrity)
    )
      fail("supplementary-snapshot", location);
    if (
      pkg.version !== pkg.lock.version ||
      pkg.metadata.version !== pkg.version ||
      pkg.metadata.name !== pkg.name ||
      hash(JSON.stringify(pkg.files)) !== pkg.treeSha256
    )
      fail("snapshot-package-integrity", location);
    for (const [file, digest] of Object.entries(pkg.files)) {
      allowedPackagePath(file);
      if (
        file.split("/").includes("node_modules") ||
        !/^([a-f0-9]{64})$/.test(digest.sha256) ||
        !Number.isSafeInteger(digest.size) ||
        digest.size < 0 ||
        !Number.isInteger(digest.mode) ||
        digest.mode < 0 ||
        digest.mode > 0o777
      )
        fail("snapshot-file", location + "/" + file);
    }
    for (const [name, range] of Object.entries({
      ...pkg.metadata.dependencies,
      ...pkg.metadata.optionalDependencies,
      ...pkg.metadata.peerDependencies,
    })) {
      const artifact = value.artifacts[name],
        target = dependencyLocation(value.packages, location, name);
      if (!artifact && !target) {
        if (
          name in (pkg.metadata.optionalDependencies ?? {}) ||
          pkg.metadata.peerDependenciesMeta?.[name]?.optional
        )
          continue;
        fail("missing-dependency", `${location}: ${name}`);
      }
      matchDependency(
        tools,
        name,
        range,
        artifact?.metadata ?? value.packages[target].metadata,
      );
    }
  }
  for (const name of specification.singletons)
    if (
      Object.entries(value.packages).filter(
        ([location, pkg]) =>
          pkg.name === name && location === "node_modules/" + name,
      ).length !== 1 ||
      Object.values(value.packages).filter((pkg) => pkg.name === name)
        .length !== 1
    )
      fail("duplicate-singleton", name);
}
export async function prepare(options) {
  const started = performance.now(),
    tools = toolchain(),
    snapshotFile = fs.realpathSync(options.snapshot),
    manifestFile = fs.realpathSync(options.artifacts);
  if (
    !/^[a-f0-9]{64}$/.test(options["snapshot-sha256"] ?? "") ||
    hash(fs.readFileSync(snapshotFile)) !== options["snapshot-sha256"]
  )
    fail("snapshot-hash", "explicit sealed snapshot digest required");
  const value = json(snapshotFile);
  validateSnapshot(value, tools);
  const mode = options.mode ?? "offline";
  if (!["offline", "frozen"].includes(mode))
    fail("mode", "offline or explicitly selected frozen");
  if (
    (mode === "offline" && options.install) ||
    (mode === "frozen" && options.cache)
  )
    fail("mode-input", "offline accepts cache; frozen accepts install");
  const install =
      mode === "frozen" ? installDirectory(options.install) : undefined,
    cache = mode === "offline" ? actualDirectory(options.cache) : undefined;
  const destination = newOutput(options.out, [
    snapshotFile,
    manifestFile,
    ...(install ? [install] : [cache]),
  ]);
  const scratch = tempOwned(path.dirname(destination), ".is-preflight-");
  let owner;
  try {
    const selected = await artifactsFrom(
      manifestFile,
      scratch.directory,
      tools,
    );
    newOutput(destination, [
      snapshotFile,
      ...selected.inputs,
      ...(install ? [install] : [cache]),
    ]);
    for (const [name, artifact] of Object.entries(selected.artifacts)) {
      const expected = value.artifacts[name];
      if (
        artifact.sha256 !== expected.sha256 ||
        artifact.revision !== expected.revision ||
        !same(artifact.metadata, expected.metadata) ||
        !same(artifact.sourceFiles, expected.sourceFiles)
      )
        fail("snapshot-artifact-mismatch", name);
    }
    for (const [name, expected] of Object.entries(value.supplementary ?? {})) {
      const actual = selected.supplementary[name];
      if (
        !actual ||
        actual.sha256 !== expected.sha256 ||
        actual.integrity !== expected.integrity ||
        !same(actual.metadata, expected.metadata) ||
        !same(actual.files, expected.files)
      )
        fail("snapshot-supplementary-mismatch", name);
    }
    if (
      Object.keys(selected.supplementary).length !==
      Object.keys(value.supplementary ?? {}).length
    )
      fail("snapshot-supplementary-count", "inputs changed");
    const inputPackage = (location, pkg) =>
      pkg.origin === "supplementary"
        ? selected.supplementary[pkg.name].target
        : checkedFile(path.dirname(install), location);
    if (install)
      for (const [location, pkg] of Object.entries(value.packages)) {
        const files = packageFiles(inputPackage(location, pkg));
        if (!same(files, pkg.files))
          fail(
            "frozen-package-integrity",
            `${pkg.name}@${pkg.version} (${location})`,
          );
      }
    fs.mkdirSync(destination);
    owner = { directory: destination, token: randomUUID() };
    fs.writeFileSync(
      destination + "/.is-consumer-owner.json",
      JSON.stringify(owner),
    );
    for (const dir of ["artifacts", "evidence", "tmp", "cache"])
      fs.mkdirSync(destination + "/" + dir);
    for (const file of ["npm-user.conf", "npm-global.conf"])
      fs.writeFileSync(destination + "/tmp/" + file, "");
    const local = {};
    for (const artifact of Object.values(selected.artifacts)) {
      const filename = artifact.name.replaceAll("/", "-") + ".tgz",
        relative = "artifacts/" + filename;
      fs.copyFileSync(artifact.archive, destination + "/" + relative);
      if (
        hash(fs.readFileSync(destination + "/" + relative)) !== artifact.sha256
      )
        fail("artifact-copy-integrity", artifact.name);
      local[artifact.name] = relative;
    }
    const dependencies = {
      ...specification.pins,
      ...Object.fromEntries(
        Object.entries(local).map(([name, file]) => [name, "file:" + file]),
      ),
    };
    const packageJson = {
      name: "owned-is-consumer",
      version: "0.0.0",
      private: true,
      type: "module",
      dependencies,
    };
    fs.writeFileSync(
      destination + "/package.json",
      JSON.stringify(packageJson, null, 2) + "\n",
    );
    const packages = { "": packageJson, ...value.optionalLock };
    for (const [location, pkg] of Object.entries(value.packages)) {
      let resolved = pkg.lock.resolved;
      if (mode === "offline") {
        let bytes;
        try {
          bytes =
            pkg.origin === "supplementary"
              ? fs.readFileSync(selected.supplementary[pkg.name].archive)
              : await tools.cacache.get.byDigest(
                  path.join(cache, "_cacache"),
                  pkg.lock.integrity,
                );
        } catch {
          fail(
            "offline-cache-miss",
            `${pkg.name}@${pkg.version} ${pkg.lock.integrity}; use explicit frozen mode with a verified snapshot or supply the missing cache artifact`,
          );
        }
        const actual =
          "sha512-" + createHash("sha512").update(bytes).digest("base64");
        if (actual !== pkg.lock.integrity)
          fail("offline-cache-integrity", pkg.name);
        // Inspect headers before copying a registry archive into the owned cache.
        await inspectArchive(bytes, tools, { registry: true });
        await tools.cacache.put(
          path.join(destination, "cache/_cacache"),
          "is-consumer:" + pkg.lock.integrity,
          bytes,
          { integrity: pkg.lock.integrity },
        );
      }
      packages[location] = { ...pkg.lock, resolved };
      if (mode === "frozen") {
        const target = path.join(destination, location);
        fs.mkdirSync(target, { recursive: true });
        for (const [relative, entry] of Object.entries(pkg.files)) {
          const from = checkedFile(inputPackage(location, pkg), relative),
            bytes = fs.readFileSync(from);
          if (hash(bytes) !== entry.sha256)
            fail("input-changed", location + "/" + relative);
          const to = path.join(target, relative);
          fs.mkdirSync(path.dirname(to), { recursive: true });
          fs.writeFileSync(to, bytes, { flag: "wx", mode: entry.mode });
          fs.chmodSync(to, entry.mode);
        }
      }
    }
    for (const [name, file] of Object.entries(local)) {
      const artifact = selected.artifacts[name],
        bytes = fs.readFileSync(destination + "/" + file);
      packages["node_modules/" + name] = {
        version: artifact.version,
        resolved: "file:" + file,
        integrity:
          "sha512-" + createHash("sha512").update(bytes).digest("base64"),
        ...Object.fromEntries(
          [
            "dependencies",
            "peerDependencies",
            "peerDependenciesMeta",
            "engines",
          ]
            .filter((key) => artifact.metadata[key])
            .map((key) => [key, artifact.metadata[key]]),
        ),
      };
    }
    const generatedLock = {
      name: packageJson.name,
      version: packageJson.version,
      lockfileVersion: 3,
      requires: true,
      packages,
    };
    fs.writeFileSync(
      destination + "/package-lock.json",
      JSON.stringify(generatedLock, null, 2) + "\n",
    );
    const env = {
      PATH:
        path.dirname(process.execPath) +
        path.delimiter +
        "/usr/bin" +
        path.delimiter +
        "/bin",
      CI: "1",
      TMPDIR: destination + "/tmp",
    };
    if (mode === "offline") {
      const output = command(
        process.execPath,
        [
          tools.cli,
          "ci",
          "--offline",
          "--ignore-scripts",
          "--no-audit",
          "--no-fund",
          "--userconfig=" + destination + "/tmp/npm-user.conf",
          "--globalconfig=" + destination + "/tmp/npm-global.conf",
          "--cache=" + destination + "/cache",
        ],
        { cwd: destination, env },
      );
      fs.writeFileSync(destination + "/evidence/npm-ci.log", output + "\n");
    } else
      for (const [name, file] of Object.entries(local))
        await extractArchive(
          destination + "/" + file,
          destination + "/node_modules/" + name,
          tools,
        );
    for (const [location, pkg] of Object.entries(value.packages)) {
      const directory = path.join(destination, location);
      if (!fs.existsSync(directory + "/package.json")) {
        if (mode === "offline" && !pkg.required) continue;
        fail("output-required-package-missing", location);
      }
      if (fs.lstatSync(directory).isSymbolicLink())
        fail("output-package-link", location);
      const metadata = json(directory + "/package.json");
      if (metadata.name !== pkg.name || metadata.version !== pkg.version)
        fail("output-package-version", location);
      if (mode === "frozen" && !same(packageFiles(directory), pkg.files))
        fail("output-package-integrity", location);
    }
    const lockCheck = command(
      process.execPath,
      [
        tools.cli,
        "ci",
        "--dry-run",
        "--offline",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--userconfig=" + destination + "/tmp/npm-user.conf",
        "--globalconfig=" + destination + "/tmp/npm-global.conf",
        "--cache=" + destination + "/cache",
      ],
      { cwd: destination, env },
    );
    fs.writeFileSync(
      destination + "/evidence/npm-lock-check.log",
      lockCheck + "\n",
    );
    const session = selected.artifacts["@linked.cm/sessions"];
    fs.mkdirSync(destination + "/build");
    fs.cpSync(
      destination + "/node_modules/@linked.cm/sessions/src",
      destination + "/build/src",
      { recursive: true },
    );
    fs.copyFileSync(
      destination + "/node_modules/@linked.cm/sessions/package.json",
      destination + "/build/package.json",
    );
    for (const name of ["tsconfig.json", "tsconfig.build.json"])
      fs.writeFileSync(
        destination + "/build/" + name,
        command("git", ["show", session.revision + ":" + name], {
          cwd: session.source,
        }) + "\n",
      );
    command(
      process.execPath,
      [
        destination + "/node_modules/typescript/bin/tsc",
        "-p",
        "tsconfig.build.json",
      ],
      { cwd: destination + "/build", env },
    );
    const built = packageFiles(destination + "/build/lib"),
      packed = packageFiles(
        destination + "/node_modules/@linked.cm/sessions/lib",
      );
    if (!same(built, packed))
      fail(
        "current-build-archive-mismatch",
        "sessions emitted output differs from immutable input",
      );
    for (const name of ["verify-is-consumer.mjs", "execution-closure.mjs"])
      fs.copyFileSync(path.join(here, name), destination + "/evidence/" + name);
    fs.copyFileSync(
      path.join(here, "../tests/fixtures/is-consumer/consumer.ts.fixture"),
      destination + "/consumer.ts",
    );
    const proof = command(
      process.execPath,
      [
        "--unhandled-rejections=strict",
        destination + "/evidence/verify-is-consumer.mjs",
        destination,
      ],
      { cwd: destination, env },
    );
    fs.writeFileSync(destination + "/evidence/verification.log", proof + "\n");
    const provenance = {
      schema: 1,
      mode,
      node: process.versions.node,
      npm: specification.npm,
      toolchain: tools.provenance,
      snapshotSha256: options["snapshot-sha256"],
      sourceLockSha256: value.lockSha256,
      optionalLockOnly: value.optionalLock,
      generatedLockSha256: hash(
        fs.readFileSync(destination + "/package-lock.json"),
      ),
      packages: Object.fromEntries(
        Object.entries(value.packages).map(([key, pkg]) => [
          key,
          {
            name: pkg.name,
            version: pkg.version,
            treeSha256: pkg.treeSha256,
            registryIntegrity: pkg.lock.integrity,
            required: pkg.required,
            installed: fs.existsSync(
              path.join(destination, key, "package.json"),
            ),
          },
        ]),
      ),
      artifacts: selected.artifacts,
      supplementary: Object.fromEntries(
        Object.entries(selected.supplementary).map(
          ([name, { target, ...entry }]) => [name, entry],
        ),
      ),
      verification: json(destination + "/evidence/verification.json"),
    };
    fs.writeFileSync(
      destination + "/evidence/provenance.json",
      JSON.stringify(provenance, null, 2) + "\n",
    );
    return {
      output: destination,
      mode,
      packages: Object.keys(value.packages).length,
      lockSha256: provenance.generatedLockSha256,
      seconds: Number(((performance.now() - started) / 1000).toFixed(3)),
      verification: provenance.verification,
    };
  } catch (error) {
    if (owner && !options["keep-failed"])
      removeOwned(owner.directory, owner.token);
    throw error;
  } finally {
    removeOwned(scratch.directory, scratch.token);
  }
}
export function argumentsOf(argv) {
  const [command, ...args] = argv,
    options = {};
  for (let i = 0; i < args.length; i += 2) {
    if (
      !/^--[a-z0-9-]+$/.test(args[i] ?? "") ||
      !args[i + 1] ||
      args[i + 1].startsWith("--")
    )
      fail("arguments", "use --name value pairs");
    const key = args[i].slice(2);
    const allowed =
      command === "snapshot"
        ? ["install", "lock", "artifacts", "out"]
        : [
            "snapshot",
            "snapshot-sha256",
            "artifacts",
            "out",
            "mode",
            "cache",
            "install",
            "keep-failed",
          ];
    if (!allowed.includes(key)) fail("arguments", "unknown " + key);
    if (key === "keep-failed" && args[i + 1] !== "true")
      fail("arguments", "keep-failed requires true");
    if (Object.hasOwn(options, key)) fail("arguments", "duplicate " + key);
    options[key] = args[i + 1];
  }
  return { command, options };
}
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const { command: mode, options } = argumentsOf(process.argv.slice(2));
    if (!["snapshot", "prepare"].includes(mode))
      fail(
        "usage",
        "snapshot --install DIR --lock FILE --artifacts FILE --out NEWFILE | prepare --snapshot FILE --snapshot-sha256 HASH --artifacts FILE --out NEWDIR [--mode offline --cache DIR | --mode frozen --install DIR]",
      );
    const result = await (mode === "snapshot"
      ? snapshot(options)
      : prepare(options));
    const summary = result.verification
      ? {
          ...result,
          verification: {
            imports: result.verification.imports,
            browser: result.verification.browser,
            calendar: result.verification.calendar,
            physical: result.verification.physical,
            actualPackages: Object.keys(result.verification.installedInventory)
              .length,
            transitionalNotificationLegacy:
              result.verification.transitionalNotificationLegacy,
          },
        }
      : result;
    console.log(JSON.stringify(summary, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
