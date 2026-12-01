/**
 * RP-O03 — the deployment topology, checked as a document.
 *
 * Nothing here starts a container. The plan is explicit that the real stack is
 * brought up by RP-I04/RP-I07 under the operator's authorisation, so this suite
 * asserts the properties that make the stack safe *before* anyone runs it:
 *
 *   - every image is pinned by digest, so a restart on Thursday runs Tuesday's
 *     bytes;
 *   - the database publishes no port and sits on a network with no gateway;
 *   - the event stream is unbuffered, so a browser sees frames as they happen;
 *   - identity headers are overwritten rather than appended, so a client cannot
 *     forge one.
 *
 * Each of those is a property of the two config files, and each of them breaks
 * silently in production if it is wrong — which is exactly why they are tested
 * here rather than discovered by a user whose page stopped updating.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { parse as parseYaml } from "yaml";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../infra/", import.meta.url));
const composeSource = readFileSync(`${root}compose.yml`, "utf8");
const proxySource = readFileSync(`${root}proxy.conf`, "utf8");
const deploySource = readFileSync(`${root}deploy.md`, "utf8");

interface ComposeService {
  image?: string;
  ports?: string[];
  expose?: string[];
  networks?: string[];
  volumes?: string[];
  environment?: Record<string, string> | string[];
  depends_on?: Record<string, { condition?: string }> | string[];
  healthcheck?: { test?: string[] | string };
  shm_size?: string;
}

interface ComposeFile {
  services: Record<string, ComposeService>;
  networks?: Record<string, { internal?: boolean; driver?: string }>;
  volumes?: Record<string, unknown>;
}

const compose = parseYaml(composeSource) as ComposeFile;

/** `repo:tag@sha256:<64 hex>` — the tag is decoration, the digest is the identity. */
const PINNED = /^[a-z0-9][a-z0-9._/-]*(?::[\w.-]+)?@sha256:[0-9a-f]{64}$/;

function service(name: string): ComposeService {
  const found = compose.services[name];
  if (found === undefined) throw new Error(`compose.yml has no service ${name}`);
  return found;
}

function env(serviceName: string): Record<string, string> {
  const raw = service(serviceName).environment;
  if (raw === undefined) return {};
  if (Array.isArray(raw)) {
    return Object.fromEntries(
      raw.map((entry) => {
        const index = entry.indexOf("=");
        return index === -1 ? [entry, ""] : [entry.slice(0, index), entry.slice(index + 1)];
      }),
    );
  }
  return Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, String(value)]));
}

describe("RP-O03 every image is pinned by digest", () => {
  it("uses repo@sha256:<64 hex> for every service", () => {
    for (const [name, definition] of Object.entries(compose.services)) {
      const image = definition.image;
      expect(image, `${name} has no image`).toBeTypeOf("string");
      expect(PINNED.test(image!), `${name}: ${image}`).toBe(true);
      // Only digits after `sha256:`, not a partial prefix. A truncated digest is
      // the failure mode that looks pinned but is not.
      const digest = image!.slice(image!.indexOf("sha256:") + 7);
      expect(digest, `${name}: ${image}`).toHaveLength(64);
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("never pins a bare tag on its own", () => {
    for (const [name, definition] of Object.entries(compose.services)) {
      const image = definition.image!;
      if (image.includes("@")) continue;
      throw new Error(`${name} uses the mutable tag ${image} with no digest`);
    }
    // And there is no `build:` escape hatch quietly reintroducing a local image.
    expect(composeSource).not.toMatch(/^\s*build:/m);
  });

  it("pins the three images the topology actually depends on", () => {
    // If someone adds a service later this case does not fail — the two above do.
    // This one states the intent: proxy, database and web bundle.
    expect(service("proxy").image).toContain("nginx");
    expect(service("db").image).toContain("postgres:18");
    expect(service("web").image).toContain("rotaryphone/web:");
  });
});

describe("RP-O03 the database is unreachable from outside", () => {
  it("publishes no host port for the database", () => {
    // `expose` is documentation inside the network; `ports` publishes to the host.
    expect(service("db").ports ?? []).toEqual([]);
    expect(service("db").expose).toEqual(["5432"]);
  });

  it("never binds the database to 0.0.0.0 through any other service", () => {
    // A `5432:` anywhere in the file would be a published database port.
    expect(composeSource).not.toMatch(/"?(?:0\.0\.0\.0:)?5432:5432"?/);
    expect(composeSource).not.toMatch(/-\s*"5432"/);
  });

  it("keeps the database off the edge network entirely", () => {
    expect(service("db").networks).toEqual(["back"]);
    // ...and the edge is where published ports live.
    expect(service("proxy").networks).toContain("edge");
  });

  it("makes the back network internal so it has no default gateway", () => {
    const back = compose.networks?.back;
    expect(back, "compose.yml declares no back network").toBeDefined();
    expect(back!.internal).toBe(true);
    // The databases, the coordinator and the runner live there.
    for (const name of ["db", "coordinator", "runner"]) {
      expect(service(name).networks, name).toEqual(["back"]);
    }
  });

  it("only publishes ports on the proxy", () => {
    for (const [name, definition] of Object.entries(compose.services)) {
      if (name === "proxy") continue;
      expect(definition.ports ?? [], `${name} publishes a host port`).toEqual([]);
    }
    expect(service("proxy").ports).toEqual(["80:80", "443:443"]);
  });

  it("gives the database a real shm size", () => {
    // The default 64m /dev/shm makes parallel DDL fail with "could not resize
    // shared memory segment" — the same failure that broke the test suite.
    expect(service("db").shm_size).toBe("1gb");
  });
});

describe("RP-O03 the runner is the only holder of the docker socket", () => {
  it("mounts docker.sock into the runner and nowhere else", () => {
    const holders = Object.entries(compose.services)
      .filter(([, definition]) =>
        (definition.volumes ?? []).some((volume) => volume.includes("/var/run/docker.sock")),
      )
      .map(([name]) => name);

    expect(holders).toEqual(["runner"]);
  });

  it("mounts the credential directory read-only", () => {
    const runnerVolumes = service("runner").volumes ?? [];
    const credentials = runnerVolumes.find((volume) => volume.includes("/var/lib/rotaryphone/credentials"));
    expect(credentials).toBeDefined();
    // A `:ro` suffix is the difference between "the runner can read the token"
    // and "a compromised runner can rewrite it for every other instance".
    expect(credentials!.endsWith(":ro")).toBe(true);
  });

  it("declares a healthcheck for every service so depends_on can wait", () => {
    for (const [name, definition] of Object.entries(compose.services)) {
      expect(definition.healthcheck, `${name} has no healthcheck`).toBeDefined();
      const test = definition.healthcheck!.test;
      const rendered = Array.isArray(test) ? test.join(" ") : String(test);
      expect(rendered.length, `${name} healthcheck is empty`).toBeGreaterThan(0);
    }
  });

  it("waits for the database before starting the api", () => {
    const depends = service("api").depends_on as Record<string, { condition?: string }>;
    expect(depends.db?.condition).toBe("service_healthy");
  });

  it("refuses to boot without the two required secrets", () => {
    const db = env("db");
    // `${VAR:?message}` makes compose fail instead of substituting an empty string.
    expect(db.POSTGRES_PASSWORD).toContain(":?");
    expect(env("api").DATABASE_URL).toContain("POSTGRES_PASSWORD");
    expect(composeSource).not.toMatch(/POSTGRES_PASSWORD:\s*rotary\b/);
  });

  it("names a volume for every stateful directory", () => {
    const volumes = Object.keys(compose.volumes ?? {});
    expect(volumes).toEqual(expect.arrayContaining(["pgdata", "runs", "mirrors", "credentials"]));
  });
});

describe("RP-O03 the proxy presents one origin", () => {
  it("redirects plain HTTP with a permanent redirect", () => {
    expect(proxySource).toContain("return 308 https://$host$request_uri");
  });

  it("routes /api/ to the api and everything else to the bundle", () => {
    expect(proxySource).toContain("location /api/ {");
    expect(proxySource).toContain("proxy_pass http://rotaryphone_api;");
    const upstreams = [...proxySource.matchAll(/upstream\s+(\S+)\s*\{([^}]*)\}/g)].map((match) => ({
      name: match[1],
      body: match[2],
    }));
    const api = upstreams.find((entry) => entry.name === "rotaryphone_api");
    const web = upstreams.find((entry) => entry.name === "rotaryphone_web");
    expect(api?.body).toContain("server api:8080");
    expect(web?.body).toContain("server web:8080");
  });

  it("turns off buffering for the event stream and nothing else", () => {
    const block = eventStreamBlock();
    expect(block).toContain("proxy_buffering off;");
    expect(block).toContain("proxy_cache off;");
    expect(block).toContain("gzip off;");
    // The generic API location must still buffer: an unbuffered /api/ would hold a
    // PHP-style slow-client socket on every report download.
    const generalApi = locationBlock("/api/");
    expect(generalApi).toContain("proxy_buffering on;");
  });

  it("keeps the stream alive far longer than the default 60s", () => {
    const block = eventStreamBlock();
    const readTimeout = /proxy_read_timeout\s+(\d+)s/.exec(block);
    expect(readTimeout).not.toBeNull();
    expect(Number(readTimeout![1])).toBeGreaterThanOrEqual(3600);
    // and nginx's own keepalive must outlast a typical idle period too
    expect(proxySource).toMatch(/keepalive_timeout\s+75s/);
  });

  it("forwards Last-Event-ID untouched", () => {
    // Reconnection resumes from this header; dropping it replays the whole log.
    expect(proxySource).toContain("proxy_set_header Last-Event-ID $http_last_event_id;");
  });

  it("overwrites rather than appends the identity headers", () => {
    // `proxy_set_header X-Rotaryphone-User "";` replaces an inbound value.
    // `$proxy_add_x_forwarded_for`-style appends would preserve a forged claim.
    expect(proxySource).toContain('proxy_set_header X-Rotaryphone-User "";');
    expect(proxySource).toContain('proxy_set_header X-Rotaryphone-Roles "";');
    expect(proxySource).not.toMatch(/X-Rotaryphone-User\s+\$http_/);
  });

  it("generates the request id instead of accepting one", () => {
    expect(proxySource).toContain("map $request_id $rotaryphone_request_id {");
    expect(proxySource).toContain("proxy_set_header X-Request-Id $rotaryphone_request_id;");
    expect(proxySource).not.toMatch(/X-Request-Id\s+\$http_x_request_id/);
  });

  it("does not cache the API or the html entry point", () => {
    expect(locationBlock("/api/")).toContain('add_header Cache-Control "no-store" always;');
    // index.html must revalidate, or a deploy strands clients on a dead bundle.
    expect(proxySource).toContain('add_header Cache-Control "no-cache" always;');
    // Hashed assets may be cached forever.
    expect(proxySource).toContain('add_header Cache-Control "public, immutable" always;');
  });

  it("answers /healthz without a backend", () => {
    const healthBlock = locationBlock("/healthz");
    expect(healthBlock).toContain('return 200 "ok\\n";');
    expect(healthBlock).not.toContain("proxy_pass");
  });

  it("sets the transport security headers", () => {
    for (const header of [
      "Strict-Transport-Security",
      "X-Content-Type-Options",
      "Referrer-Policy",
      "X-Frame-Options",
    ]) {
      expect(proxySource).toContain(header);
    }
    expect(proxySource).toMatch(/ssl_protocols\s+TLSv1\.2\s+TLSv1\.3;/);
    expect(proxySource).toContain("server_tokens off;");
  });
});

describe("RP-O03 the runbook states the parts a machine cannot check", () => {
  it("documents the upgrade order and the rollback path", () => {
    for (const heading of ["## Topology", "## Starting, upgrading, rolling back", "### Rollback"]) {
      expect(deploySource).toContain(heading);
    }
    // A rollback that only reverts images does not restore a migrated schema.
    expect(deploySource).toContain("pgdata");
  });

  it("records how a digest is refreshed", () => {
    expect(deploySource).toContain("docker buildx imagetools inspect");
    expect(deploySource).toMatch(/never on the production host/);
  });

  it("says what the ticket does not do", () => {
    // The plan requires the pilot deployment to be authorised separately; a
    // runbook that claims otherwise invites someone to run it.
    expect(deploySource).toContain("## What this ticket does not do");
    expect(deploySource).toMatch(/RP-I04/);
    expect(deploySource).toMatch(/authori[sz]ation/);
  });

  it("explains why the stream must not be buffered", () => {
    expect(deploySource).toMatch(/proxy_buffering off/);
    expect(deploySource).toMatch(/Last-Event-ID/);
  });
});

/** The `location ~ ^/api/v1/projects/[^/]+/events$ { … }` block, braces balanced. */
function eventStreamBlock(): string {
  const start = proxySource.indexOf("location ~ ^/api/v1/projects/[^/]+/events$ {");
  expect(start, "proxy.conf has no event-stream location").toBeGreaterThan(-1);
  return balancedBlock(start);
}

/** A prefix `location <key> { … }` block, or a `location = <key> { … }` block. */
function locationBlock(key: string): string {
  for (const pattern of [`location ${key} {`, `location = ${key} {`]) {
    const start = proxySource.indexOf(pattern);
    if (start !== -1) return balancedBlock(start);
  }
  throw new Error(`proxy.conf has no location for ${key}`);
}

function balancedBlock(start: number): string {
  const open = proxySource.indexOf("{", start);
  let depth = 0;
  for (let index = open; index < proxySource.length; index += 1) {
    const character = proxySource[index];
    if (character === "{") depth += 1;
    else if (character === "}") {
      depth -= 1;
      if (depth === 0) return proxySource.slice(open, index + 1);
    }
  }
  throw new Error("unbalanced block in proxy.conf");
}
