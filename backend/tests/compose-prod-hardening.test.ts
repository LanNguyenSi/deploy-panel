import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";

/**
 * Static guards for the prod compose hardening (docs/configuration.md,
 * "Docker deployment" / "Production checklist"):
 *   1. docker-compose.prod.yml fails closed on POSTGRES_PASSWORD (both the
 *      db service and the backend DATABASE_URL), on ALLOWED_GITHUB_LOGINS
 *      (empty = "any verified GitHub user", never a prod default) and on
 *      PANEL_TOKEN and APP_SECRETS_KEY (an empty value fails the backend's
 *      config check, so the stack must not start without them). The
 *      dev file keeps its fallbacks so local dev keeps working.
 *   2. Every prod service rotates its logs (json-file 10m x 5) and has a
 *      mem_limit, a cpus cap and a pids_limit.
 *   3. Only the dev file pins a top-level project `name:`; the prod file
 *      must not have one (its project name comes from the app directory on
 *      the server; a name there would orphan the live pgdata volume).
 *   4. The prod file has ONE public-origin variable, PANEL_PUBLIC_ORIGIN:
 *      BACKEND_URL, CORS_ORIGINS, FRONTEND_URL and the NEXT_PUBLIC_API_URL
 *      build arg all take it with the panel's own domain as the `:-` default
 *      (no `:?`: an existing deployment whose .env predates these variables
 *      keeps booting; a required variable would fail its next deploy at
 *      `compose`). It is deliberately not a value in .env.example, so an
 *      .env made from the template cannot override the prod origins, and
 *      entries for the four reused names in such an .env stay ignored by
 *      the prod file. The localhost default for BACKEND_URL is what sent
 *      OAuth logins to GitHub's redirect_uri_mismatch page.
 *   5. The frontend waits for the backend's health check (the same
 *      `condition: service_healthy` gate as the dev file), which needs the
 *      backend healthcheck block the prod file was missing.
 *   6. Every base image of the two Dockerfiles and both compose files is
 *      pinned as name:tag@sha256:<digest>, and one tag has one digest. Only
 *      the form is asserted, never a digest value, so a digest update stays
 *      green without a change here.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");

const prodText = readFileSync(path.join(repoRoot, "docker-compose.prod.yml"), "utf8");
const devText = readFileSync(path.join(repoRoot, "docker-compose.yml"), "utf8");

// js-yaml expands YAML anchors/aliases on load, so `logging: *default-logging`
// reads back as the resolved object.
interface ComposeService {
  logging?: { driver?: string; options?: Record<string, string> };
  mem_limit?: string;
  cpus?: number;
  pids_limit?: number;
  [key: string]: unknown;
}
interface ComposeFile {
  name?: string;
  services: Record<string, ComposeService>;
}

function load(text: string): ComposeFile {
  return yaml.load(text) as ComposeFile;
}

const prod = load(prodText);
const dev = load(devText);
const prodServices = Object.keys(prod.services).sort();

const envExampleText = readFileSync(path.join(repoRoot, ".env.example"), "utf8");

// Keys a compose-run .env (or a template copy of one) would set, in every
// form docker compose reads as an assignment: `KEY=value`, `export KEY=value`
// and `KEY: value`, leading whitespace allowed. Comments and blank lines are
// not assignments.
function dotenvKeys(text: string): string[] {
  const keys: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*[=:]/);
    if (match) keys.push(match[1]);
  }
  return keys;
}

function envExampleKeys(): string[] {
  return dotenvKeys(envExampleText);
}

describe("docker-compose.prod.yml: fail-closed env wiring", () => {
  it("requires POSTGRES_PASSWORD with :? in both the db service and DATABASE_URL", () => {
    const matches = prodText.match(/\$\{POSTGRES_PASSWORD:\?[^}]*\}/g) ?? [];
    expect(matches, "db POSTGRES_PASSWORD and backend DATABASE_URL both use :?").toHaveLength(2);
    expect(prodText).not.toMatch(/POSTGRES_PASSWORD:-/);
    expect(prodText).not.toContain("deploy_panel_prod");
  });

  it("requires ALLOWED_GITHUB_LOGINS with :? (no empty-value fallback)", () => {
    expect(prodText).toMatch(/\$\{ALLOWED_GITHUB_LOGINS:\?[^}]*\}/);
    expect(prodText).not.toMatch(/ALLOWED_GITHUB_LOGINS:-/);
  });

  it.each(["PANEL_TOKEN", "APP_SECRETS_KEY"])(
    "requires %s with :? (no bare forwarding, no empty-value fallback)",
    (name) => {
      // Parsed backend environment, not the raw text: a commented-out line or
      // a renamed key would still match a text regex.
      const env = prod.services.backend.environment as Record<string, string>;
      expect(env[name]).toMatch(new RegExp(`^\\$\\{${name}:\\?[^}]+\\}$`));
      expect(prodText).not.toMatch(new RegExp(`\\$\\{${name}(:-|\\})`));
    },
  );

  it("dev keeps its fallbacks: POSTGRES_PASSWORD deploy_panel and empty ALLOWED_GITHUB_LOGINS", () => {
    expect(devText).toContain("${POSTGRES_PASSWORD:-deploy_panel}");
    expect(devText).toMatch(/ALLOWED_GITHUB_LOGINS:-\}/);
  });

  it(".env.example leaves POSTGRES_PASSWORD unset: a template .env keeps the prod stack refused", () => {
    // The `:?` guard refuses only an unset or empty value, so any non-empty
    // placeholder in the template would pass it and a prod volume would be
    // initialized from a value public in this repo. The entry stays in the
    // file, commented out, so it is still documented.
    expect(envExampleKeys()).not.toContain("POSTGRES_PASSWORD");
    expect(envExampleText).toMatch(/^# POSTGRES_PASSWORD=$/m);
  });
});

describe("TRUSTED_RELAY_SERVER_IDS reaches the backend container", () => {
  it.each([
    ["prod", prod],
    ["dev", dev],
  ])("%s compose forwards it with an empty default", (_name, file) => {
    const env = file.services.backend.environment as Record<string, string>;
    expect(env.TRUSTED_RELAY_SERVER_IDS).toBe("${TRUSTED_RELAY_SERVER_IDS:-}");
  });

  it(".env.example documents it as an optional commented entry", () => {
    expect(envExampleText).toMatch(/^# TRUSTED_RELAY_SERVER_IDS=$/m);
  });
});

describe("the alert settings reach the backend container", () => {
  const names = ["NTFY_URL", "NTFY_TOPIC", "NTFY_TOKEN", "ALERT_SERVER_IDS"];
  it.each(names.flatMap((name) => [["prod", name, prod] as const, ["dev", name, dev] as const]))(
    "%s compose forwards %s with an empty default",
    (_file, name, file) => {
      const env = file.services.backend.environment as Record<string, string>;
      expect(env[name]).toBe(`\${${name}:-}`);
    },
  );

  it.each(names)(".env.example documents %s as a commented entry", (name) => {
    expect(envExampleText).toMatch(new RegExp(`^# ${name}=$`, "m"));
  });
});

describe("docker-compose.prod.yml: logging and resource limits", () => {
  it("prod defines exactly the db, backend and frontend services", () => {
    expect(prodServices).toEqual(["backend", "db", "frontend"]);
  });

  it.each(["db", "backend", "frontend"])("%s rotates logs (json-file, 10m x 5)", (name) => {
    expect(prod.services[name].logging).toEqual({
      driver: "json-file",
      options: { "max-size": "10m", "max-file": "5" },
    });
  });

  it.each([
    ["db", "1g"],
    ["backend", "512m"],
    ["frontend", "512m"],
  ])("%s caps memory at %s", (name, limit) => {
    expect(prod.services[name].mem_limit).toBe(limit);
  });

  // cpus stays at 1.0: Docker refuses to start a container whose cpus is
  // above the host's core count, and this repo records no host size, so a
  // value above 1.0 could fail the panel's own self-deploy. Each value is
  // asserted exactly so removing or raising any one fails here.
  it.each([
    ["db", 1.0],
    ["backend", 1.0],
    ["frontend", 1.0],
  ])("%s caps CPU at %s", (name, cpus) => {
    expect(prod.services[name].cpus).toBe(cpus);
  });

  it.each([
    ["db", 256],
    ["backend", 256],
    ["frontend", 128],
  ])("%s caps processes at %s", (name, pidsLimit) => {
    expect(prod.services[name].pids_limit).toBe(pidsLimit);
  });
});

describe("compose project names", () => {
  it("prod has NO top-level name (its project name must stay directory-derived)", () => {
    expect(prod.name).toBeUndefined();
  });

  it("dev pins name: deploy-panel-dev so it can never join the prod project", () => {
    expect(dev.name).toBe("deploy-panel-dev");
  });
});

describe("docker-compose.prod.yml: one prod-only public origin variable", () => {
  const DOMAIN = "https://deploy-panel.opentriologue.ai";
  const ORIGIN_REF = `\${PANEL_PUBLIC_ORIGIN:-${DOMAIN}}`;
  const NAMES = ["BACKEND_URL", "CORS_ORIGINS", "FRONTEND_URL", "NEXT_PUBLIC_API_URL"];

  it("the panel-domain default is referenced exactly four times, all via PANEL_PUBLIC_ORIGIN", () => {
    const matches = prodText.match(/\$\{PANEL_PUBLIC_ORIGIN:-https:\/\/deploy-panel\.opentriologue\.ai\}/g);
    expect(matches, "BACKEND_URL, CORS_ORIGINS, FRONTEND_URL and NEXT_PUBLIC_API_URL").toHaveLength(4);
  });

  it.each(NAMES)(
    "%s is filled from PANEL_PUBLIC_ORIGIN, never interpolated with its own default",
    (name) => {
      expect(prodText).not.toMatch(new RegExp(`${name}:-`));
      if (name === "NEXT_PUBLIC_API_URL") {
        const build = prod.services.frontend.build as { args?: Record<string, string> };
        expect(build.args?.NEXT_PUBLIC_API_URL).toBe(ORIGIN_REF);
      } else {
        expect((prod.services.backend.environment as Record<string, string>)[name]).toBe(ORIGIN_REF);
      }
    },
  );

  it("the four assignment lines interpolate only PANEL_PUBLIC_ORIGIN, no .env.example key", () => {
    const originLines = prodText
      .split(/\r?\n/)
      .filter((line) => /^\s*(BACKEND_URL|CORS_ORIGINS|FRONTEND_URL|NEXT_PUBLIC_API_URL):/.test(line));
    expect(originLines.map((line) => line.trim().split(":")[0]).sort()).toEqual([...NAMES].sort());
    // Keys the template defines (comments ignored): none of them may appear
    // as an interpolation on the origin lines, or an .env made from
    // .env.example could override a prod origin.
    const templateKeys = envExampleKeys();
    expect(templateKeys.length).toBeGreaterThan(0);
    for (const line of originLines) {
      const interpolated = [...line.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]);
      expect([...new Set(interpolated)].sort()).toEqual(["PANEL_PUBLIC_ORIGIN"]);
      for (const name of interpolated) {
        expect(templateKeys, `${name} is a .env.example key`).not.toContain(name);
      }
    }
  });

  it("dotenvKeys parses every assignment form docker compose reads", () => {
    expect(dotenvKeys("export PANEL_PUBLIC_ORIGIN=x")).toEqual(["PANEL_PUBLIC_ORIGIN"]);
    expect(dotenvKeys("PANEL_PUBLIC_ORIGIN: x")).toEqual(["PANEL_PUBLIC_ORIGIN"]);
    expect(dotenvKeys("  PANEL_PUBLIC_ORIGIN=x")).toEqual(["PANEL_PUBLIC_ORIGIN"]);
    expect(dotenvKeys("# PANEL_PUBLIC_ORIGIN=x")).toEqual([]);
  });

  it(".env.example defines no PANEL_PUBLIC_ORIGIN (a template .env cannot set it)", () => {
    expect(envExampleKeys()).not.toContain("PANEL_PUBLIC_ORIGIN");
    expect(envExampleText).not.toMatch(/^\s*(?:export\s+)?PANEL_PUBLIC_ORIGIN\s*[=:]/m);
  });
});

describe("CI validates docker-compose.prod.yml with the Compose CLI", () => {
  const ciText = readFileSync(path.join(repoRoot, ".github/workflows/ci.yml"), "utf8");

  interface WorkflowStep {
    name?: string;
    env?: Record<string, string>;
    run?: string;
    uses?: string;
  }
  interface Workflow {
    jobs: Record<string, { steps: WorkflowStep[] }>;
  }

  const ci = yaml.load(ciText) as Workflow;
  const dockerSteps = ci.jobs.docker.steps;

  // The validation step is the one running the Compose CLI against the prod
  // file; found by its command, not by its name, so renaming it cannot
  // silently drop the assertions below.
  const configSteps = dockerSteps.filter(
    (step) => step.run?.includes("docker-compose.prod.yml") && step.run?.includes("config"),
  );
  expect(configSteps, "the docker job has a compose config step for the prod file").toHaveLength(1);
  const configStep = configSteps[0];

  // Every ${VAR:?name} reference in the prod file, as a set of names.
  const requiredVars = [...new Set([...prodText.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*):\?[^}]*\}/g)].map((m) => m[1]))].sort();

  it("the config step reads no ambient .env (--env-file /dev/null)", () => {
    expect(requiredVars.length).toBeGreaterThanOrEqual(2);
    expect(configStep.run).toContain("--env-file /dev/null");
    expect(configStep.run).toContain("config -q");
  });

  it("derives at least the two known required variables from the prod file", () => {
    // Guards the derivation regex itself: if it ever matched nothing, the
    // per-variable assertion below would pass vacuously.
    expect(requiredVars).toEqual(expect.arrayContaining(["ALLOWED_GITHUB_LOGINS", "POSTGRES_PASSWORD"]));
  });

  it.each(requiredVars)(
    "%s (required by :? in docker-compose.prod.yml) has a dummy in the config step env",
    (name) => {
      const value = configStep.env?.[name];
      expect(value, `${name} needs a dummy in the config step's env:`).toBeTruthy();
      expect(typeof value).toBe("string");
    },
  );
});

describe("scripts/smoke-check.sh: printed docker compose commands use the prod file", () => {
  const smokeText = readFileSync(path.join(repoRoot, "scripts/smoke-check.sh"), "utf8");

  it("every docker compose command the script can print carries -f docker-compose.prod.yml", () => {
    // The script prints a docker compose command only inside double-quoted
    // strings (the remediation hints passed to fail()). Today there is
    // exactly one (the migrate hint after an HTTP 500 on /api/v1/apps);
    // the assertion covers any number of them, so a future hint cannot
    // point at the dev file, which pins name: deploy-panel-dev and would
    // exec into the wrong stack on a prod server.
    const printed = [...smokeText.matchAll(/"([^"]*docker compose[^"]*)"/g)].map((m) => m[1]);
    expect(printed.length).toBeGreaterThanOrEqual(1);
    for (const command of printed) {
      expect(command).toMatch(/docker compose -f docker-compose\.prod\.yml\b/);
    }
  });
});

describe("docker-compose.prod.yml: frontend start order and backend healthcheck", () => {
  it("frontend waits for the backend to become healthy (not just to start)", () => {
    expect(prod.services.frontend.depends_on).toEqual({ backend: { condition: "service_healthy" } });
  });

  it("backend declares the same healthcheck block as the dev file", () => {
    expect(prod.services.backend.healthcheck).toEqual(dev.services.backend.healthcheck);
    expect(prod.services.backend.healthcheck).toBeDefined();
  });
});

describe("docker-compose.prod.yml: network topology", () => {
  const services = prod.services as Record<string, { networks?: string[]; ports?: unknown }>;
  const networks = (prod as unknown as { networks: Record<string, { internal?: boolean; external?: boolean }> })
    .networks;

  it("the internal network has no gateway and traefik stays external", () => {
    expect(networks.internal.internal).toBe(true);
    expect(networks.traefik.external).toBe(true);
  });

  it("db is attached to internal only", () => {
    expect(services.db.networks).toEqual(["internal"]);
  });

  it("backend is attached to both networks (egress via traefik, db via internal)", () => {
    expect([...(services.backend.networks ?? [])].sort()).toEqual(["internal", "traefik"]);
  });

  it("frontend is not attached to internal", () => {
    expect(services.frontend.networks ?? []).not.toContain("internal");
  });

  it("db publishes no ports", () => {
    expect(services.db.ports).toBeUndefined();
  });
});

describe("base images are pinned by digest", () => {
  const fromDockerfiles = ["backend/Dockerfile", "frontend/Dockerfile"].flatMap((file) =>
    [...readFileSync(path.join(repoRoot, file), "utf8").matchAll(/^[ \t]*FROM[ \t]+(\S+)/gim)].map(
      (m) => [file, m[1]] as const,
    ),
  );
  const fromCompose = (
    [
      ["docker-compose.prod.yml", prod],
      ["docker-compose.yml", dev],
    ] as const
  ).flatMap(([file, compose]) =>
    Object.values(compose.services).flatMap((service) =>
      typeof service.image === "string" ? [[file, service.image] as const] : [],
    ),
  );
  const images = [...fromDockerfiles, ...fromCompose];

  it("finds a base image in each of the four files", () => {
    // Without this, a file the extraction reads nothing from passes vacuously.
    expect([...new Set(images.map(([file]) => file))]).toEqual([
      "backend/Dockerfile",
      "frontend/Dockerfile",
      "docker-compose.prod.yml",
      "docker-compose.yml",
    ]);
  });

  it.each(images)("%s: %s carries a tag and a full digest", (_file, image) => {
    expect(image).toMatch(/^[^@\s]+:[^@:/\s]+@sha256:[0-9a-f]{64}$/);
  });

  it("one tag has one digest across the four files", () => {
    const digests: Record<string, Set<string>> = {};
    for (const [, image] of images) {
      const [tag, digest] = image.split("@");
      (digests[tag] ??= new Set()).add(digest);
    }
    for (const [tag, found] of Object.entries(digests)) {
      expect([...found], `${tag} is pinned to different digests`).toHaveLength(1);
    }
  });
});
