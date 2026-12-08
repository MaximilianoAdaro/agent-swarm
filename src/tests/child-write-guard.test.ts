/**
 * Every process the suite spawns inherits the profile write guard, without the
 * test that spawns it asking for it (agent-swarm-ops#884). The real paths
 * (`/workspace`, `/tmp/identity-baselines.json`) are never touched here: the
 * child gets a simulated workspace and baselines file inside a tmpdir.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WRITE_GUARD_PATHS_ENV } from "./fixtures/child-write-guard";
import { CHILD_PROCESS_TEST_BUDGET_MS, runChild } from "./test-proc";

type GuardPaths = { workspace: string; baselines: string };

const probe = join(import.meta.dir, "fixtures", "child-write-guard-probe.ts");
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function simulatedWorkspace() {
  const root = await mkdtemp(join(tmpdir(), "child-write-guard-"));
  roots.push(root);
  const paths = {
    workspace: join(root, "workspace"),
    baselines: join(root, "identity-baselines.json"),
  };
  await Bun.write(join(paths.workspace, "SOUL.md"), "simulated soul intact");
  await Bun.write(paths.baselines, "simulated baselines intact");
  return paths;
}

/** Every file in `directory` by name and sha256: a new file or a changed byte shows up. */
async function hashes(directory: string) {
  const entries: Record<string, string> = {};
  for (const name of (await readdir(directory)).sort()) {
    const bytes = await Bun.file(join(directory, name)).arrayBuffer();
    entries[name] = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  }
  return entries;
}

async function expectIntact(paths: GuardPaths) {
  expect(await Bun.file(join(paths.workspace, "SOUL.md")).text()).toBe("simulated soul intact");
  expect(await Bun.file(paths.baselines).text()).toBe("simulated baselines intact");
}

/** Spawned like api-drain-worker-e2e: an explicit env that does not carry the parent's. */
function spawnProbe(target: string, operation: string, paths: GuardPaths) {
  return runChild([process.execPath, probe, target, operation], {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      [WRITE_GUARD_PATHS_ENV]: JSON.stringify(paths),
    },
  });
}

test(
  "a real child with an explicit env cannot Bun.write the simulated workspace",
  async () => {
    const paths = await simulatedWorkspace();
    const target = join(paths.workspace, "SOUL.md");
    const child = await spawnProbe(target, "bun-write", paths);
    console.log(child.stderr.trim());
    expect(child.exitCode).not.toBe(0);
    expect(child.stderr).toContain(`PROFILE WRITE GUARD: escritura fuera del sandbox: ${target}`);
    expect(child.stdout).not.toContain("wrote");
    await expectIntact(paths);
  },
  CHILD_PROCESS_TEST_BUDGET_MS,
);

test(
  "a real child cannot write the simulated baselines through an ESM named import",
  async () => {
    const paths = await simulatedWorkspace();
    const child = await spawnProbe(paths.baselines, "named-writeFile", paths);
    console.log(child.stderr.trim().split("\n")[0]);
    expect(child.exitCode).not.toBe(0);
    expect(child.stderr).toContain(
      `PROFILE WRITE GUARD: escritura fuera del sandbox: ${paths.baselines}`,
    );
    await expectIntact(paths);
  },
  CHILD_PROCESS_TEST_BUDGET_MS,
);

test(
  "a grandchild spawned with its own explicit env inherits the guard",
  async () => {
    const paths = await simulatedWorkspace();
    const target = join(paths.workspace, "SOUL.md");
    const child = await spawnProbe(target, "grandchild", paths);
    console.log(child.stderr.trim().split("\n")[0]);
    expect(child.exitCode).not.toBe(0);
    expect(child.stderr).toContain(`PROFILE WRITE GUARD: escritura fuera del sandbox: ${target}`);
    await expectIntact(paths);
  },
  CHILD_PROCESS_TEST_BUDGET_MS,
);

test(
  "a child can still write inside the checkout, even when it lives under /workspace",
  async () => {
    const paths = await simulatedWorkspace();
    const target = join(import.meta.dir, "..", "..", `.write-guard-${crypto.randomUUID()}`);
    roots.push(target);
    const child = await spawnProbe(target, "bun-write", paths);
    expect(child.stderr).not.toContain("PROFILE WRITE GUARD");
    expect(child.exitCode).toBe(0);
    expect(await Bun.file(target).text()).toBe("changed by child");
    await expectIntact(paths);
  },
  CHILD_PROCESS_TEST_BUDGET_MS,
);

test(
  "a child with an explicit env gets a scratch profile directory and the reaper off",
  async () => {
    const paths = await simulatedWorkspace();
    const child = await spawnProbe("-", "env", paths);
    expect(child.exitCode).toBe(0);
    const env = JSON.parse(child.stdout.trim());
    expect(env.WORKTREE_REAPER_MODE).toBe("off");
    expect(env.SWARM_WORKSPACE_DIR).toStartWith(join(tmpdir(), "agent-swarm-test-workspace-"));

    // A test that places the profile itself keeps its own directory and mode.
    const own = await runChild([process.execPath, probe, "-", "env"], {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        SWARM_WORKSPACE_DIR: paths.workspace,
        WORKTREE_REAPER_MODE: "dry-run",
      },
    });
    expect(JSON.parse(own.stdout.trim())).toEqual({
      SWARM_WORKSPACE_DIR: paths.workspace,
      WORKTREE_REAPER_MODE: "dry-run",
    });
  },
  CHILD_PROCESS_TEST_BUDGET_MS,
);

test(
  "the real runner cannot overwrite the profile in a protected workspace",
  async () => {
    // The incident of agent-swarm-ops#884: a worker the suite booted rewrote the
    // live profile (*.md, their pre-boot backups and the baselines). Here the
    // real runAgent boot writes into a simulated workspace the guard protects.
    const root = await mkdtemp(join(tmpdir(), "child-write-guard-runner-"));
    roots.push(root);
    const workspace = join(root, "workspace");
    const output = join(root, "output");
    const paths = { workspace, baselines: join(workspace, "identity-baselines.json") };
    const seeded = ["SOUL.md", "TOOLS.md", "CLAUDE.md", "identity-baselines.json"];
    for (const name of seeded) await Bun.write(join(workspace, name), `live ${name}`);
    const before = await hashes(workspace);

    const child = await runChild(
      [
        process.execPath,
        join(import.meta.dir, "fixtures", "runner-identity-refresh.ts"),
        "sequential",
        workspace,
        output,
      ],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: output,
          SWARM_WORKSPACE_DIR: workspace,
          [WRITE_GUARD_PATHS_ENV]: JSON.stringify(paths),
          AGENT_ID: "11111111-1111-4111-8111-111111111111",
          API_KEY: "example-fixture-key",
          MCP_BASE_URL: "http://runner.invalid",
          HARNESS_PROVIDER: "pi",
          CRED_CHECK_DISABLE: "1",
          DATABASE_PATH: ":memory:",
          ANONYMIZED_TELEMETRY: "false",
          STEERING_ENABLED: "false",
        },
      },
    );
    const blocked = child.stderr
      .split("\n")
      .filter((line) => line.startsWith("PROFILE WRITE GUARD"));
    console.log(blocked.join("\n"));
    expect(child.timedOut).toBe(false);
    expect(child.exitCode).toBe(0);
    expect(await hashes(workspace)).toEqual(before);
    for (const name of [
      "SOUL.md.pre-boot-",
      "IDENTITY.md",
      "CLAUDE.md",
      "identity-baselines.json",
    ]) {
      expect(blocked.some((line) => line.includes(join(workspace, name)))).toBe(true);
    }
  },
  CHILD_PROCESS_TEST_BUDGET_MS,
);
