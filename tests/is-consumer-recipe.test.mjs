import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  safeRelative,
  allowedPackagePath,
  newOutput,
  packageFiles,
  removeOwned,
  specification,
  validateSnapshot,
  requiredLocations,
  toolchain,
  inspectArchive,
  argumentsOf,
  prepare,
} from "../scripts/prepare-is-consumer.mjs";
const root = fs.mkdtempSync(
    path.join(fs.realpathSync(os.tmpdir()), "is-recipe-unit-"),
  ),
  tools = toolchain();
after(() => fs.rmSync(root, { recursive: true }));
const digest = (value) => createHash("sha256").update(value).digest("hex");
function frozen() {
  const packages = {};
  for (const [name, version] of Object.entries(specification.pins)) {
    const metadata = { name, version },
      files = {
        "package.json": {
          sha256: digest(JSON.stringify(metadata)),
          mode: 0o644,
          size: JSON.stringify(metadata).length,
        },
      };
    packages["node_modules/" + name] = {
      name,
      version,
      required: true,
      metadata,
      files,
      treeSha256: digest(JSON.stringify(files)),
      lock: {
        version,
        integrity: "sha512-" + Buffer.alloc(64).toString("base64"),
        resolved:
          "https://registry.example/" + name.replaceAll("/", "-") + ".tgz",
      },
    };
  }
  return {
    schema: 1,
    node: specification.node,
    npm: specification.npm,
    platform: process.platform,
    arch: process.arch,
    packages,
    artifacts: Object.fromEntries(
      Object.entries(specification.artifacts).map(([name, version]) => [
        name,
        { name, version, metadata: { name, version } },
      ]),
    ),
  };
}
test("relative data paths refuse traversal and config while ordinary hidden package data stays valid", () => {
  for (const value of [
    "../outside",
    "a/../b",
    "/absolute",
    "a\\b",
    "a//b",
    "a/./b",
    "x\0y",
    "",
  ])
    assert.throws(() => safeRelative(value), /unsafe-path/);
  for (const value of [
    ".env",
    "a/.env.prod",
    "a/.npmrc",
    "a/.git/config",
    "a/.cache/data",
  ])
    assert.throws(() => allowedPackagePath(value), /owner-config/);
  for (const value of ["lib/index.js", ".well-known/schema.json", "lib/env.js"])
    assert.equal(allowedPackagePath(value), value);
});
test("output ownership refuses existing or overlapping paths with an unchanged input control", () => {
  const input = path.join(root, "input");
  fs.mkdirSync(input);
  fs.writeFileSync(input + "/keep", "unchanged");
  assert.throws(() => newOutput(input), /not-new/);
  assert.throws(() => newOutput(input + "/child", [input]), /overlaps/);
  assert.equal(newOutput(root + "/new-output", [input]), root + "/new-output");
  assert.equal(fs.readFileSync(input + "/keep", "utf8"), "unchanged");
});
test("package snapshot rejects links and configuration before reading them; nested dependencies remain separate", () => {
  const pkg = root + "/package-files";
  fs.mkdirSync(pkg);
  fs.writeFileSync(pkg + "/ok", "data");
  fs.mkdirSync(pkg + "/node_modules");
  fs.writeFileSync(pkg + "/node_modules/ignored", "separate");
  assert.deepEqual(Object.keys(packageFiles(pkg)), ["ok"]);
  const before = packageFiles(pkg);
  fs.symlinkSync(root + "/input/keep", pkg + "/link");
  assert.throws(() => packageFiles(pkg), /special-file/);
  fs.unlinkSync(pkg + "/link");
  fs.writeFileSync(pkg + "/.env", "synthetic");
  assert.throws(() => packageFiles(pkg), /owner-config/);
  fs.unlinkSync(pkg + "/.env");
  assert.deepEqual(packageFiles(pkg), before);
});
test("cleanup needs the exact owned token and real directory; nearby authorized cleanup succeeds", () => {
  const owned = root + "/cleanup";
  fs.mkdirSync(owned);
  fs.writeFileSync(
    owned + "/.is-consumer-owner.json",
    JSON.stringify({ directory: owned, token: "exact" }),
  );
  assert.throws(() => removeOwned(owned, "wrong"), /cleanup-refused/);
  assert.ok(fs.existsSync(owned));
  const link = root + "/cleanup-link";
  fs.symlinkSync(owned, link);
  assert.throws(() => removeOwned(link, "exact"), /cleanup-refused/);
  fs.unlinkSync(link);
  removeOwned(owned, "exact");
  assert.equal(fs.existsSync(owned), false);
});
test("sealed snapshot schema rejects version, file, registry and duplicate identity changes against the exact pin control", () => {
  const control = frozen();
  assert.doesNotThrow(() => validateSnapshot(control, tools));
  const cases = [
    (value) =>
      (value.packages["node_modules/@_linked/core"].version = "2.45.0"),
    (value) =>
      (value.packages["node_modules/react"].files["package.json"].sha256 =
        "0".repeat(64)),
    (value) =>
      (value.packages["node_modules/react"].lock.resolved =
        "https://user:secret@registry.example/react.tgz"),
    (value) =>
      (value.packages["node_modules/x/node_modules/@_linked/core"] =
        structuredClone(value.packages["node_modules/@_linked/core"])),
    (value) =>
      (value.packages["node_modules/../escape"] = structuredClone(
        value.packages["node_modules/react"],
      )),
  ];
  for (const mutate of cases) {
    const value = structuredClone(control);
    mutate(value);
    assert.throws(() => validateSnapshot(value, tools));
    assert.doesNotThrow(() => validateSnapshot(control, tools));
  }
});
test("dependency aliases use actual npm identity/range rules and mandatory missing edges refuse", () => {
  const control = frozen();
  control.packages["node_modules/vitest"].metadata.dependencies = {
    react: "^19.0.0",
  };
  assert.doesNotThrow(() => validateSnapshot(control, tools));
  const alias = structuredClone(control);
  alias.packages["node_modules/react-alias"] = structuredClone(
    alias.packages["node_modules/react"],
  );
  alias.packages["node_modules/react-alias"].name = "alias-target";
  alias.packages["node_modules/react-alias"].metadata.name = "alias-target";
  alias.packages["node_modules/react-alias"].lock.name = "alias-target";
  alias.packages["node_modules/vitest"].metadata.dependencies = {
    "react-alias": "npm:alias-target@^19.0.0",
  };
  alias.packages["node_modules/react-alias"].required = true;
  assert.doesNotThrow(() => validateSnapshot(alias, tools));
  for (const range of ["^18.0.0", "latest", "file:../owner"]) {
    const value = structuredClone(control);
    value.packages["node_modules/vitest"].metadata.dependencies.react = range;
    assert.throws(() => validateSnapshot(value, tools));
  }
  const missing = structuredClone(control);
  missing.packages["node_modules/vitest"].metadata.dependencies.missing =
    "1.0.0";
  assert.throws(
    () => validateSnapshot(missing, tools),
    /missing-required-dependency/,
  );
});
test("CLI rejects typos, duplicates and accidental cleanup flags with valid explicit modes", () => {
  for (const args of [
    ["prepare", "--network", "true"],
    ["prepare", "--out", "a", "--out", "b"],
    ["prepare", "--keep-failed", "false"],
    ["prepare", "--mode"],
  ])
    assert.throws(() => argumentsOf(args), /arguments/);
  assert.deepEqual(
    argumentsOf(["prepare", "--mode", "frozen", "--install", "input"]),
    { command: "prepare", options: { mode: "frozen", install: "input" } },
  );
});
test("archive links/config/root escapes refuse without extraction, normal package data remains accepted", async () => {
  const fixture = root + "/tar";
  fs.mkdirSync(fixture);
  fs.mkdirSync(fixture + "/package");
  fs.writeFileSync(fixture + "/package/ok", "safe");
  const normal = root + "/normal.tgz";
  await tools.tar.c({ file: normal, gzip: true, cwd: fixture }, ["package"]);
  assert.equal((await inspectArchive(normal, tools)).length, 1);
  fs.symlinkSync("../outside", fixture + "/package/link");
  const link = root + "/link.tgz";
  await tools.tar.c({ file: link, gzip: true, cwd: fixture }, ["package"]);
  await assert.rejects(inspectArchive(link, tools), /archive-special/);
  fs.unlinkSync(fixture + "/package/link");
  fs.writeFileSync(fixture + "/package/.npmrc", "synthetic");
  const config = root + "/config.tgz";
  await tools.tar.c({ file: config, gzip: true, cwd: fixture }, ["package"]);
  await assert.rejects(inspectArchive(config, tools), /owner-config/);
  fs.writeFileSync(fixture + "/outside", "outside");
  const outside = root + "/outside.tgz";
  await tools.tar.c({ file: outside, gzip: true, cwd: fixture }, ["outside"]);
  await assert.rejects(inspectArchive(outside, tools), /archive-root/);
  assert.equal((await inspectArchive(normal, tools)).length, 1);
});
test("prepare refuses unsealed or modified snapshot before creating output or modifying inputs", async () => {
  const snapshot = root + "/snapshot.json",
    artifacts = root + "/artifacts.json";
  fs.writeFileSync(snapshot, JSON.stringify(frozen()));
  fs.writeFileSync(artifacts, "{}");
  const before = fs.readFileSync(snapshot);
  const output = root + "/refused-output";
  for (const value of [
    "",
    digest(before).replace(/^./, digest(before)[0] === "a" ? "b" : "a"),
  ])
    await assert.rejects(
      prepare({ snapshot, artifacts, out: output, "snapshot-sha256": value }),
      /snapshot-hash/,
    );
  assert.deepEqual(fs.readFileSync(snapshot), before);
  assert.equal(fs.existsSync(output), false);
  assert.doesNotThrow(() => validateSnapshot(JSON.parse(before), tools));
});

test("optional lock-only subtree is allowed absent or installed; mandatory reachability cannot hide behind optional metadata", () => {
  const control = frozen(),
    name = "optional-helper",
    location = "node_modules/" + name;
  control.packages["node_modules/vitest"].metadata.optionalDependencies = {
    [name]: "1.0.0",
  };
  control.optionalLock = {
    [location]: {
      version: "1.0.0",
      optional: true,
      integrity: "sha512-" + Buffer.alloc(64).toString("base64"),
      resolved: "https://registry.example/optional-helper.tgz",
    },
  };
  assert.doesNotThrow(() => validateSnapshot(control, tools));
  assert.equal(requiredLocations(control).has(location), false);
  const present = structuredClone(control),
    metadata = { name, version: "1.0.0" },
    files = {};
  present.packages[location] = {
    name,
    version: "1.0.0",
    metadata,
    required: false,
    files,
    treeSha256: digest(JSON.stringify(files)),
    lock: present.optionalLock[location],
  };
  delete present.optionalLock[location];
  assert.doesNotThrow(() => validateSnapshot(present, tools));
  const required = structuredClone(control);
  required.packages["node_modules/react"].metadata.dependencies = {
    [name]: "1.0.0",
  };
  assert.throws(() => validateSnapshot(required, tools), /missing-required/);
  const mislabeled = structuredClone(present);
  mislabeled.packages["node_modules/react"].metadata.dependencies = {
    [name]: "1.0.0",
  };
  assert.throws(
    () => validateSnapshot(mislabeled, tools),
    /required-reachability/,
  );
  mislabeled.packages[location].required = true;
  assert.doesNotThrow(() => validateSnapshot(mislabeled, tools));
  const extra = structuredClone(control);
  extra.optionalLock["node_modules/unused"] = {
    ...extra.optionalLock[location],
  };
  assert.throws(() => validateSnapshot(extra, tools), /unreachable/);
});

test("conventional credential components normalize case and portable spellings, preserving public fixtures", () => {
  const denied = [
    ".netrc",
    "nested/_NETRC",
    "nested/.AWS/credentials",
    ".ssh/id_ed25519",
    "deep/.Ssh./id_rsa",
    ".gnupg/private-keys-v1.d/key",
    ".kube/config",
    ".docker/config.json",
    ".azure/accessTokens.json",
    "nested/.config/GCLOUD/application_default_credentials.json",
    ".git-credentials",
    "deep/.ｎｅｔｒｃ",
    "deep/.NETRC ",
    "keys/id_ed25519",
    "nested/.npmrc",
    ".ENV.local",
  ];
  for (const name of denied)
    assert.throws(() => allowedPackagePath(name), /owner-config-forbidden/);
  for (const name of [
    "src/credentials.ts",
    "fixtures/public/id_ed25519.pub",
    "fixtures/public/certificate.pem",
    ".well-known/schema.json",
    ".config/public/schema.json",
    "nested/netrc-example.txt",
    "src/environment.ts",
  ])
    assert.equal(allowedPackagePath(name), name);
  assert.throws(() => allowedPackagePath("nested\\.netrc"), /unsafe-path/);
});
test("conventional credential files are rejected before their payload is read or hashed", () => {
  const directory = root + "/before-read";
  fs.mkdirSync(directory);
  const target = directory + "/.netrc";
  fs.writeFileSync(target, "synthetic-not-a-secret");
  const original = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = function (file, ...args) {
    if (String(file) === target) {
      reads++;
      throw Error("credential payload read");
    }
    return original.call(this, file, ...args);
  };
  try {
    assert.throws(() => packageFiles(directory), /owner-config-forbidden/);
    assert.equal(reads, 0);
  } finally {
    fs.readFileSync = original;
  }
  fs.unlinkSync(target);
  fs.writeFileSync(directory + "/public-key.pub", "public-fixture");
  assert.deepEqual(Object.keys(packageFiles(directory)), ["public-key.pub"]);
});
test("file and registry-buffer archive routes apply the same credential policy with package-root positive controls", async () => {
  const fixture = root + "/credential-archives";
  fs.mkdirSync(fixture);
  fs.mkdirSync(fixture + "/package");
  for (const member of [
    ".netrc",
    ".aws/credentials",
    ".ssh/id_ed25519",
    ".npmrc",
    ".env.local",
  ]) {
    const file = fixture + "/package/" + member;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "synthetic");
    const archive =
      root + "/credential-" + member.replaceAll("/", "-") + ".tgz";
    await tools.tar.c({ file: archive, gzip: true, cwd: fixture }, ["package"]);
    await assert.rejects(
      inspectArchive(archive, tools),
      /owner-config-forbidden/,
    );
    await assert.rejects(
      inspectArchive(fs.readFileSync(archive), tools, { registry: true }),
      /owner-config-forbidden/,
    );
    fs.rmSync(fixture + "/package", { recursive: true });
    fs.mkdirSync(fixture + "/package");
  }
  fs.writeFileSync(fixture + "/package/id_ed25519.pub", "public fixture");
  const accepted = root + "/public-fixture.tgz";
  await tools.tar.c({ file: accepted, gzip: true, cwd: fixture }, ["package"]);
  assert.ok((await inspectArchive(accepted, tools)).length);
  assert.ok(
    (await inspectArchive(fs.readFileSync(accepted), tools, { registry: true }))
      .length,
  );
  fs.renameSync(fixture + "/package", fixture + "/declaration-root");
  const declaration = root + "/declaration-root.tgz";
  await tools.tar.c({ file: declaration, gzip: true, cwd: fixture }, [
    "declaration-root",
  ]);
  assert.ok(
    (
      await inspectArchive(fs.readFileSync(declaration), tools, {
        registry: true,
      })
    ).length,
  );
});
test("sealed snapshot cannot authorize conventional credential paths even with recomputed file-tree digest", () => {
  const control = frozen();
  assert.doesNotThrow(() => validateSnapshot(control, tools));
  for (const name of [
    ".netrc",
    "nested/.AWS/credentials",
    "keys/.ssh/id_rsa",
    ".npmrc",
    ".env.local",
  ]) {
    const value = structuredClone(control),
      pkg = value.packages["node_modules/react"];
    pkg.files[name] = { sha256: digest("synthetic"), size: 9, mode: 0o600 };
    pkg.treeSha256 = digest(JSON.stringify(pkg.files));
    assert.throws(
      () => validateSnapshot(value, tools),
      /owner-config-forbidden/,
    );
  }
  const publicFixture = structuredClone(control),
    pkg = publicFixture.packages["node_modules/react"];
  pkg.files["fixtures/id_ed25519.pub"] = {
    sha256: digest("public"),
    size: 6,
    mode: 0o644,
  };
  pkg.treeSha256 = digest(JSON.stringify(pkg.files));
  assert.doesNotThrow(() => validateSnapshot(publicFixture, tools));
});
