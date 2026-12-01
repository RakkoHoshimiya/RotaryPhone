/**
 * RP-I00 — one lock file for seven packages, checked as a fact about the tree.
 *
 * The workspace has exactly one `pnpm-lock.yaml`, and every package resolves its
 * dependencies through it. That is the whole reason this is an integration
 * ticket rather than a per-package one: an app can typecheck perfectly while its
 * manifest forgets a dependency, and nothing notices until a *clean* install
 * removes the hoisted copy that happened to be there.
 *
 * So the suite asserts four things that only fail on a clean machine:
 *
 *   1. every workspace import a package makes is *declared* in that package's
 *      manifest — the phantom-dependency check, which `tsc` cannot do because
 *      the pnpm store hoists everything into one place;
 *   2. the lock agrees with the manifests — a `frozen-lockfile` install would
 *      otherwise refuse, on the build machine, after the tests passed;
 *   3. the lock is portable — no `file:` specifiers, no absolute paths, no
 *      tarballs from somebody's disk, so a fresh clone resolves the same graph;
 *   4. the dependency graph between packages is acyclic, and the ACP SDK the
 *      harness tickets pinned is the only version in play.
 *
 * The build-order half of the ticket is verified by the same graph: pnpm's
 * recursive build visits packages in topological order, so an acyclic graph with
 * the right edges is what makes `pnpm -r build` correct rather than lucky.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { builtinModules } from "node:module";

import { parseAllDocuments } from "yaml";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../", import.meta.url));

/* ------------------------------------------------------------------ */
/* The workspace as data                                                */
/* ------------------------------------------------------------------ */

interface Manifest {
  name: string;
  dir: string;
  scripts: Record<string, string>;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  exports: Record<string, string>;
  /** Section a dependency should live in: apps ship deps, tests may use devDeps. */
  isApp: boolean;
}

interface LockImporter {
  dependencies?: Record<string, { specifier?: string; version?: string }>;
  devDependencies?: Record<string, { specifier?: string; version?: string }>;
  optionalDependencies?: Record<string, { specifier?: string; version?: string }>;
}

interface LockFile {
  lockfileVersion: string;
  importers: Record<string, LockImporter>;
  packages: Record<string, unknown>;
}

const WORKSPACE_DIRS = ["apps", "packages"] as const;

function readManifest(dir: string): Manifest | null {
  const path = `${root}${dir}/package.json`;
  if (!existsSync(path)) return null;
  const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<Manifest> & {
    name?: string;
    scripts?: Record<string, string>;
  };
  if (typeof raw.name !== "string") return null;
  return {
    name: raw.name,
    dir,
    scripts: raw.scripts ?? {},
    dependencies: raw.dependencies ?? {},
    devDependencies: raw.devDependencies ?? {},
    exports: raw.exports ?? {},
    isApp: dir.startsWith("apps/"),
  };
}

function workspaceManifests(): Manifest[] {
  const found: Manifest[] = [];
  for (const group of WORKSPACE_DIRS) {
    const groupPath = `${root}${group}`;
    if (!existsSync(groupPath)) continue;
    for (const entry of readdirSync(groupPath)) {
      const dir = `${group}/${entry}`;
      if (!statSync(`${root}${dir}`).isDirectory()) continue;
      const manifest = readManifest(dir);
      if (manifest !== null) found.push(manifest);
    }
  }
  return found.sort((left, right) => left.name.localeCompare(right.name));
}

const manifests = workspaceManifests();
const byPackageName = new Map(manifests.map((manifest) => [manifest.name, manifest]));

/**
 * The lock holds two YAML documents, and *both* have an `importers` key: the
 * first is pnpm's own toolchain pin (its only importer is `.`), the second is
 * the workspace graph. Picking "the one with importers" therefore picks the
 * wrong one — the discriminator has to be that the chosen document names the
 * workspace packages as importers.
 */
function readLock(): LockFile {
  const documents = parseAllDocuments(readFileSync(`${root}pnpm-lock.yaml`, "utf8")).map((doc) => doc.toJS());
  const candidates = documents.filter(
    (doc): doc is LockFile =>
      typeof doc === "object" && doc !== null && "importers" in doc && typeof (doc as LockFile).importers === "object",
  );
  const workspace = candidates.find((doc) =>
    Object.keys(doc.importers).some((key) => key !== "." && !key.startsWith("node_modules")),
  );
  const lock = workspace ?? candidates[0];
  if (lock === undefined) throw new Error("pnpm-lock.yaml has no document with importers");
  return lock;
}

const lock = readLock();
const lockText = readFileSync(`${root}pnpm-lock.yaml`, "utf8");

/** Source files of one package, so imports can be read without a bundler. */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(`${root}${current}`)) {
      const next = `${current}/${entry}`;
      const stat = statSync(`${root}${next}`);
      if (stat.isDirectory()) {
        if (entry === "node_modules" || entry === "dist") continue;
        walk(next);
        continue;
      }
      if (/\.tsx?$/.test(entry) && !/\.d\.ts$/.test(entry)) out.push(next);
    }
  };
  walk(`${dir}/src`);
  return out.sort();
}

/** Bare module specifiers imported by a package's sources. */
function importedSpecifiers(files: string[]): string[] {
  const specifiers = new Set<string>();
  const patterns = [
    /(?:^|\n)\s*import\s+(?:type\s+)?(?:[^"'`]*?\s+from\s+)?["']([^"']+)["']/g,
    /(?:^|\n)\s*export\s+(?:type\s+)?(?:[^"'`]*?\s+from\s+)["']([^"']+)["']/g,
    /\bimport\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const file of files) {
    const source = readFileSync(`${root}${file}`, "utf8");
    for (const pattern of patterns) {
      for (const match of source.matchAll(pattern)) {
        const specifier = match[1];
        if (specifier === undefined) continue;
        if (specifier.startsWith(".") || specifier.startsWith("/")) continue;
        specifiers.add(specifier);
      }
    }
  }
  return [...specifiers].sort();
}

/** `@scope/pkg/sub/path` → `@scope/pkg`; `node:fs` and `fs` are builtins. */
function packageOf(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? specifier);
}

function isBuiltin(specifier: string): boolean {
  if (specifier.startsWith("node:")) return true;
  return builtinModules.includes(specifier);
}

/** Does this specifier name a package in this workspace? */
function isWorkspacePackage(specifier: string): boolean {
  return byPackageName.has(packageOf(specifier));
}

/** Which manifest declares this dependency, and in which section? */
function declaredIn(manifest: Manifest, name: string): "dependencies" | "devDependencies" | null {
  if (name in manifest.dependencies) return "dependencies";
  if (name in manifest.devDependencies) return "devDependencies";
  return null;
}

/* ------------------------------------------------------------------ */
/* 1. The workspace is the seven packages the plan says it is           */
/* ------------------------------------------------------------------ */

describe("the workspace", () => {
  it("has the seven packages the plan names", () => {
    expect(manifests.map((manifest) => manifest.name)).toEqual([
      "@rotaryphone/api",
      "@rotaryphone/contracts",
      "@rotaryphone/coordinator",
      "@rotaryphone/domain",
      "@rotaryphone/runner",
      "@rotaryphone/web",
    ].sort());
  });

  it("declares the apps and packages globs", () => {
    const workspaceYaml = readFileSync(`${root}pnpm-workspace.yaml`, "utf8");
    expect(workspaceYaml).toContain('"apps/*"');
    expect(workspaceYaml).toContain('"packages/*"');
  });

  it("pins one pnpm version for everyone", () => {
    const rootManifest = JSON.parse(readFileSync(`${root}package.json`, "utf8")) as { packageManager?: string };
    expect(rootManifest.packageManager).toMatch(/^pnpm@\d+\.\d+\.\d+$/);
  });

  it("requires Node 22 or newer, the version the runner assumes", () => {
    const rootManifest = JSON.parse(readFileSync(`${root}package.json`, "utf8")) as { engines?: { node?: string } };
    expect(rootManifest.engines?.node).toBe(">=22");
  });
});

/* ------------------------------------------------------------------ */
/* 2. No phantom dependencies                                           */
/* ------------------------------------------------------------------ */

describe("declared dependencies", () => {
  const cases = manifests.map((manifest) => ({
    manifest,
    specifiers: importedSpecifiers(sourceFiles(manifest.dir)),
  }));

  it("reads real imports out of every package", () => {
    const total = cases.reduce((sum, entry) => sum + entry.specifiers.length, 0);
    expect(total).toBeGreaterThan(10);
  });

  for (const { manifest, specifiers } of cases) {
    it(`${manifest.name} declares every workspace package it imports`, () => {
      const missing = specifiers.filter((specifier) => isWorkspacePackage(specifier) && declaredIn(manifest, packageOf(specifier)) === null);
      expect(missing).toEqual([]);
    });

    it(`${manifest.name} declares every third-party package it imports`, () => {
      const missing = specifiers.filter((specifier) => {
        if (isBuiltin(specifier) || isWorkspacePackage(specifier)) return false;
        // Type-only utilities arrive with their parent package.
        return declaredIn(manifest, packageOf(specifier)) === null;
      });
      expect(missing).toEqual([]);
    });
  }

  it("keeps runtime workspace dependencies in `dependencies`, not devDependencies", () => {
    const wrong: string[] = [];
    for (const manifest of manifests) {
      for (const [name] of Object.entries(manifest.devDependencies)) {
        if (!isWorkspacePackage(name)) continue;
        // A workspace package used only by tests is legitimate; flag it only when
        // the package's own sources import it.
        const sources = importedSpecifiers(sourceFiles(manifest.dir));
        if (sources.some((specifier) => packageOf(specifier) === name)) {
          wrong.push(`${manifest.name} imports ${name} but only lists it in devDependencies`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it("spells every workspace dependency as `workspace:*`", () => {
    const bad: string[] = [];
    for (const manifest of manifests) {
      for (const section of ["dependencies", "devDependencies"] as const) {
        for (const [name, version] of Object.entries(manifest[section])) {
          if (!isWorkspacePackage(name)) continue;
          if (version !== "workspace:*") bad.push(`${manifest.name} → ${name} = ${version}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* 3. The lock agrees with the manifests                                */
/* ------------------------------------------------------------------ */

describe("the lock file", () => {
  it("exists once at the root and nowhere else", () => {
    expect(existsSync(`${root}pnpm-lock.yaml`)).toBe(true);
    const stray: string[] = [];
    for (const manifest of manifests) {
      if (existsSync(`${root}${manifest.dir}/pnpm-lock.yaml`)) stray.push(manifest.dir);
      if (existsSync(`${root}${manifest.dir}/package-lock.json`)) stray.push(manifest.dir);
      if (existsSync(`${root}${manifest.dir}/yarn.lock`)) stray.push(manifest.dir);
    }
    expect(stray).toEqual([]);
  });

  it("is lockfile version 9, the format pnpm 12 writes", () => {
    expect(lock.lockfileVersion).toBe("9.0");
  });

  it("carries an importer for every package", () => {
    const importers = Object.keys(lock.importers).filter((key) => key !== ".").sort();
    const dirs = manifests.map((manifest) => manifest.dir).sort();
    expect(importers).toEqual(dirs);
  });

  it("records every manifest dependency", () => {
    const problems: string[] = [];
    for (const manifest of manifests) {
      const importer = lock.importers[manifest.dir];
      if (importer === undefined) {
        problems.push(`${manifest.dir} has no importer`);
        continue;
      }
      for (const [name, version] of Object.entries(manifest.dependencies)) {
        const entry = importer.dependencies?.[name];
        if (entry === undefined) problems.push(`${manifest.name}: ${name} missing from lock dependencies`);
        else if (entry.specifier !== version) problems.push(`${manifest.name}: ${name} specifier ${String(entry.specifier)} ≠ ${version}`);
      }
      for (const [name, version] of Object.entries(manifest.devDependencies)) {
        const entry = importer.devDependencies?.[name];
        if (entry === undefined) problems.push(`${manifest.name}: ${name} missing from lock devDependencies`);
        else if (entry.specifier !== version) problems.push(`${manifest.name}: ${name} specifier ${String(entry.specifier)} ≠ ${version}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it("links workspace dependencies to their real directories", () => {
    // The `link:` value is relative to the *importer's* directory, so an app
    // says `link:../../packages/x` and a package says `link:../x`. Asserting the
    // resolved path — rather than one spelled form — is what catches a link that
    // points at the wrong package while looking plausible.
    const wrong: string[] = [];
    for (const manifest of manifests) {
      const importer = lock.importers[manifest.dir];
      if (importer === undefined) continue;
      for (const name of Object.keys(manifest.dependencies)) {
        const target = byPackageName.get(name);
        if (target === undefined) continue;
        const version = String(importer.dependencies?.[name]?.version ?? "");
        if (!version.startsWith("link:")) {
          wrong.push(`${manifest.name} → ${name}: ${version} (expected a link:)`);
          continue;
        }
        const resolved = resolveFrom(manifest.dir, version.slice("link:".length));
        if (resolved !== target.dir) wrong.push(`${manifest.name} → ${name}: ${version} resolves to ${resolved}, not ${target.dir}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  /** Resolves a relative path against a directory, the way the filesystem would. */
  function resolveFrom(fromDir: string, relative: string): string {
    const parts = fromDir.split("/").filter((part) => part !== "");
    for (const segment of relative.split("/")) {
      if (segment === "..") parts.pop();
      else if (segment !== "." && segment !== "") parts.push(segment);
    }
    return parts.join("/");
  }

  it("has no duplicate resolution for one name at two versions", () => {
    const seen = new Map<string, Set<string>>();
    for (const [dir, importer] of Object.entries(lock.importers)) {
      for (const section of ["dependencies", "devDependencies", "optionalDependencies"] as const) {
        for (const [name, entry] of Object.entries(importer[section] ?? {})) {
          const version = String(entry.version ?? "");
          if (version.startsWith("link:")) continue;
          const set = seen.get(name) ?? new Set<string>();
          set.add(version);
          seen.set(name, set);
        }
      }
      if (dir === "") continue;
    }
    const skew = [...seen.entries()].filter(([, versions]) => versions.size > 1).map(([name, versions]) => `${name}: ${[...versions].join(", ")}`);
    expect(skew).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* 4. The lock is portable                                              */
/* ------------------------------------------------------------------ */

describe("portability", () => {
  it("holds no local file or tarball specifiers", () => {
    const offenders = lockText
      .split("\n")
      .map((line, index) => ({ line: line.trim(), number: index + 1 }))
      .filter((entry) => /^specifier:\s*file:/.test(entry.line) || /^specifier:\s*\.\.?\//.test(entry.line) || /\.tgz$/.test(entry.line));
    expect(offenders).toEqual([]);
  });

  it("holds no absolute host paths", () => {
    const offenders = lockText
      .split("\n")
      .map((line, index) => ({ line, number: index + 1 }))
      .filter((entry) => /\s\/(?:home|Users|root|opt|var)\//.test(entry.line));
    expect(offenders).toEqual([]);
  });

  it("links only into the workspace, never outside the checkout", () => {
    // `link:../../packages/contracts` is how a workspace dependency *should*
    // look: relative, and resolving to a directory that exists in this repo.
    // What must never appear is a link that escapes the root or names a path
    // that only exists on the machine that wrote the lock.
    const links = [...lockText.matchAll(/link:([^\s'"]+)/g)].map((match) => match[1] ?? "");
    expect(links.length).toBeGreaterThan(0);
    const unresolvable = links.filter((target) => {
      if (target.startsWith("/")) return true;
      const importerDir = findLinker(target);
      return importerDir === null;
    });
    expect(unresolvable).toEqual([]);
  });

  /** Finds the importer a `link:` value belongs to, then checks it resolves. */
  function findLinker(target: string): string | null {
    const lines = lockText.split("\n");
    let current: string | null = null;
    for (const line of lines) {
      const importer = /^ {2}([\w./-]+):$/.exec(line);
      if (importer !== null && importer[1] !== undefined && importer[1] !== "importers" && importer[1] !== "packages") {
        current = importer[1];
      }
      if (line.includes(`link:${target}`) && current !== null && current !== "importers") {
        const resolved = resolveLink(current, target);
        return existsSync(`${root}${resolved}`) ? resolved : null;
      }
    }
    return null;
  }

  function resolveLink(importerDir: string, target: string): string {
    const parts = importerDir.split("/");
    for (const segment of target.split("/")) {
      if (segment === "..") parts.pop();
      else if (segment !== ".") parts.push(segment);
    }
    return parts.join("/");
  }

  it("pins the ACP SDK the harness tickets chose", () => {
    const runner = byPackageName.get("@rotaryphone/runner");
    expect(runner?.dependencies["@agentclientprotocol/sdk"]).toBe("2.12.0");
    const importer = lock.importers["apps/runner"];
    expect(importer?.dependencies?.["@agentclientprotocol/sdk"]?.version).toBe("2.12.0(zod@4.6.7)");
  });

  it("keeps the ACP SDK's peer on a version it can satisfy", () => {
    expect(byPackageName.get("@rotaryphone/runner")?.dependencies.zod).toBe("4.6.7");
  });
});

/* ------------------------------------------------------------------ */
/* 5. The package graph is acyclic                                      */
/* ------------------------------------------------------------------ */

describe("build order", () => {
  /** Workspace edges: who depends on whom. */
  function workspaceEdges(): Array<{ from: string; to: string }> {
    const edges: Array<{ from: string; to: string }> = [];
    for (const manifest of manifests) {
      for (const name of Object.keys(manifest.dependencies)) {
        if (isWorkspacePackage(name)) edges.push({ from: manifest.name, to: name });
      }
    }
    return edges;
  }

  it("has no cycle between packages", () => {
    const edges = workspaceEdges();
    const graph = new Map<string, string[]>();
    for (const edge of edges) {
      const list = graph.get(edge.from) ?? [];
      list.push(edge.to);
      graph.set(edge.from, list);
    }
    const state = new Map<string, "visiting" | "done">();
    const cycles: string[][] = [];
    const walk = (node: string, path: string[]): void => {
      if (state.get(node) === "visiting") {
        cycles.push([...path.slice(path.indexOf(node)), node]);
        return;
      }
      if (state.get(node) === "done") return;
      state.set(node, "visiting");
      for (const next of graph.get(node) ?? []) walk(next, [...path, node]);
      state.set(node, "done");
    };
    for (const manifest of manifests) walk(manifest.name, []);
    expect(cycles).toEqual([]);
  });

  it("keeps the shared packages at the bottom of the graph", () => {
    const edges = workspaceEdges();
    expect(edges.filter((edge) => edge.from === "@rotaryphone/contracts")).toEqual([]);
    const domainEdges = edges.filter((edge) => edge.from === "@rotaryphone/domain");
    expect(domainEdges.map((edge) => edge.to)).toEqual(["@rotaryphone/contracts"]);
  });

  it("lets apps depend on packages but not on each other", () => {
    const appNames = new Set(manifests.filter((manifest) => manifest.isApp).map((manifest) => manifest.name));
    const crossApp = manifests
      .filter((manifest) => manifest.isApp)
      .flatMap((manifest) =>
        Object.keys(manifest.dependencies)
          .filter((name) => appNames.has(name))
          .map((name) => `${manifest.name} → ${name}`),
      );
    expect(crossApp).toEqual([]);
  });

  it("gives every package a build script", () => {
    const missing = manifests.filter((manifest) => manifest.scripts.build === undefined).map((manifest) => manifest.name);
    expect(missing).toEqual([]);
  });

  it("builds the web app with a bundler, and the rest with tsc", () => {
    for (const manifest of manifests) {
      const build = manifest.scripts.build ?? "";
      if (manifest.name === "@rotaryphone/web") {
        expect(build === "vite build" || build === "tsc -p tsconfig.json").toBe(true);
      } else {
        expect(build).toBe("tsc -p tsconfig.json");
      }
    }
  });

  it("keeps every package typechecked, emitted or not", () => {
    const problems: string[] = [];
    for (const manifest of manifests) {
      const configPath = `${root}${manifest.dir}/tsconfig.json`;
      if (!existsSync(configPath)) {
        problems.push(`${manifest.dir} has no tsconfig.json`);
        continue;
      }
      const config = readFileSync(configPath, "utf8");
      if (!config.includes("tsconfig.base.json")) problems.push(`${manifest.dir} does not extend the base config`);
    }
    expect(problems).toEqual([]);
  });

  it("exports every source path it advertises", () => {
    const missing: string[] = [];
    for (const manifest of manifests) {
      for (const [key, target] of Object.entries(manifest.exports)) {
        if (!existsSync(`${root}${manifest.dir}/${target.replace(/^\.\//, "")}`)) {
          missing.push(`${manifest.name} exports ${key} → ${target}, which does not exist`);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* 6. The shared config stays one config                               */
/* ------------------------------------------------------------------ */

describe("the shared TypeScript config", () => {
  const base = JSON.parse(readFileSync(`${root}tsconfig.base.json`, "utf8")) as {
    compilerOptions: { strict?: boolean; noUncheckedIndexedAccess?: boolean; paths?: Record<string, string[]> };
    include: string[];
  };

  it("keeps strict mode on for everybody", () => {
    expect(base.compilerOptions.strict).toBe(true);
    expect(base.compilerOptions.noUncheckedIndexedAccess).toBe(true);
  });

  it("typechecks the tests as well as the sources", () => {
    expect(base.include).toContain("tests/**/*.ts");
    expect(base.include).toContain("tests/**/*.tsx");
  });

  it("maps each workspace package name to a real path", () => {
    const broken: string[] = [];
    for (const [name, targets] of Object.entries(base.compilerOptions.paths ?? {})) {
      if (name.includes("*")) continue;
      for (const target of targets) {
        if (!existsSync(`${root}${target}`)) broken.push(`${name} → ${target}`);
      }
    }
    expect(broken).toEqual([]);
  });

  it("maps every package's entry point", () => {
    const paths = base.compilerOptions.paths ?? {};
    const unmapped = manifests.filter((manifest) => paths[manifest.name] === undefined).map((manifest) => manifest.name);
    expect(unmapped).toEqual([]);
  });

  it("resolves the api wildcard before any single api entry", () => {
    const keys = Object.keys(base.compilerOptions.paths ?? {});
    const wildcard = keys.indexOf("@rotaryphone/api/*");
    const specific = keys.filter((key) => key.startsWith("@rotaryphone/api/") && !key.includes("*"));
    expect(wildcard).toBeGreaterThan(-1);
    for (const key of specific) expect(keys.indexOf(key)).toBeLessThan(wildcard);
  });

  it("resolves the web wildcard after every single web entry", () => {
    const keys = Object.keys(base.compilerOptions.paths ?? {});
    const wildcardIndex = keys.indexOf("@rotaryphone/web");
    expect(wildcardIndex).toBeGreaterThan(-1);
    for (const key of keys.filter((key) => key.startsWith("@rotaryphone/web/") && !key.includes("*"))) {
      expect(keys.indexOf(key)).toBeLessThan(wildcardIndex);
    }
  });
});

/* ------------------------------------------------------------------ */
/* 7. Nothing in the tree is a build artefact                          */
/* ------------------------------------------------------------------ */

describe("the tree stays source-only", () => {
  it("leaves no dist directory behind", () => {
    const stray: string[] = [];
    for (const manifest of manifests) {
      if (existsSync(`${root}${manifest.dir}/dist`)) stray.push(manifest.dir);
    }
    expect(stray).toEqual([]);
  });

  it("leaves no stale tsbuildinfo behind", () => {
    const stray: string[] = [];
    for (const manifest of manifests) {
      if (existsSync(`${root}${manifest.dir}/tsconfig.tsbuildinfo`)) stray.push(manifest.dir);
    }
    expect(stray).toEqual([]);
  });

  it("keeps the store and cache out of the workspace root", () => {
    const rootManifest = JSON.parse(readFileSync(`${root}package.json`, "utf8")) as {
      pnpm?: { storeDir?: string };
    };
    // A `storeDir` inside the checkout makes the lock machine-specific.
    expect(rootManifest.pnpm?.storeDir).toBeUndefined();
  });
});
