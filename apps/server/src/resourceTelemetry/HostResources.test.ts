import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { RESOURCE_MONITOR_PROTOCOL_VERSION } from "@t3tools/contracts/resourceTelemetry";
import type * as NodeOS from "node:os";
import { hostPressureWarningKinds } from "@t3tools/contracts/resourceTelemetry";
import * as AgentScope from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as Config from "../config.ts";
import * as HostResources from "./HostResources.ts";
import * as NativeTelemetryClient from "./NativeTelemetryClient.ts";
import * as WindowsFixedDrives from "./windowsFixedDrives.ts";

// An 8-CPU host; every cpus() call advances each CPU by 100 ms at `host.busy` utilization.
const host = vi.hoisted(() => ({
  busy: 0,
  reads: 0,
  load: 0,
  loadFive: 0,
  loadFifteen: 0,
  disk: { bavail: 512 * 1024 * 1024, blocks: 1024 * 1024 * 1024, bsize: 512 } as {
    bavail: number;
    blocks: number;
    bsize: number;
    frsize?: number;
  },
  worktreesDisk: null as { bavail: number; blocks: number; bsize: number } | null,
  disksByPath: {} as Record<string, { bavail: number; blocks: number; bsize: number }>,
  hungStatfsPaths: new Set<string>(),
  deferredStatfs: new Map<string, () => void>(),
  onStatfsStart: null as ((path: string) => void) | null,
  realPaths: {} as Record<string, string | null>,
  hangRealPath: false,
  realpathCalls: 0,
  hangStatfs: false,
  statfsCalls: 0,
}));
vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  realpath: (path: string) => {
    host.realpathCalls++;
    if (host.hangRealPath) return new Promise(() => {});
    if (Object.hasOwn(host.realPaths, path)) {
      const resolved = host.realPaths[path];
      return resolved === null
        ? Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))
        : Promise.resolve(resolved);
    }
    return Promise.resolve(path);
  },
  statfs: (path: string) => {
    host.statfsCalls++;
    host.onStatfsStart?.(path);
    if (host.hangStatfs || host.hungStatfsPaths.has(path)) return new Promise(() => {});
    const exact = host.disksByPath[path];
    const disk =
      exact ?? (path.endsWith("/worktrees") && host.worktreesDisk ? host.worktreesDisk : host.disk);
    const resolved = { ...disk, ffree: 420_000 };
    if (host.deferredStatfs.has(path)) {
      return new Promise<typeof resolved>((resolve) => {
        host.deferredStatfs.set(path, () => resolve(resolved));
      });
    }
    return Promise.resolve(resolved);
  },
}));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeOS>();
  return {
    ...actual,
    totalmem: () => 4 * 1024 ** 3,
    loadavg: () => [host.load, host.loadFive, host.loadFifteen],
    availableParallelism: () => 8,
    cpus: () => {
      const elapsed = 100 * host.reads++;
      const times = {
        user: elapsed * host.busy,
        nice: 0,
        sys: 0,
        idle: elapsed * (1 - host.busy),
        irq: 0,
      };
      return Array.from({ length: 8 }, () => ({ model: "test", speed: 1, times }));
    },
  };
});
const setup = (busy = 0) => {
  host.busy = busy;
  host.reads = 0;
  host.load = 0;
  host.loadFive = 0;
  host.loadFifteen = 0;
  host.disk = { bavail: 512 * 1024 * 1024, blocks: 1024 * 1024 * 1024, bsize: 512 };
  host.worktreesDisk = null;
  host.disksByPath = {};
  host.hungStatfsPaths = new Set();
  host.deferredStatfs = new Map();
  host.onStatfsStart = null;
  host.realPaths = {};
  host.hangRealPath = false;
  host.realpathCalls = 0;
  host.hangStatfs = false;
  host.statfsCalls = 0;
};

const layerConfig = Config.layerTest(process.cwd(), { prefix: "host-resources-" }).pipe(
  Layer.provide(NodeServices.layer),
);

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const cgroup = "/sys/fs/cgroup/t3.slice/server.scope";
const unlimitedCgroup = {
  "/proc/self/cgroup": ["0::/t3.slice/server.scope\n"],
  "/proc/meminfo": [`MemTotal: ${4 * 1024 * 1024} kB\nMemAvailable: ${2 * 1024 * 1024} kB\n`],
  [`${cgroup}/cpu.max`]: ["max 100000\n"],
  [`${cgroup}/cpu.stat`]: ["usage_usec 5000000\n"],
  [`${cgroup}/memory.max`]: ["max\n"],
  [`${cgroup}/memory.current`]: [`${600 * MiB}\n`],
  [`${cgroup}/memory.stat`]: [`anon ${450 * MiB}\ninactive_file ${100 * MiB}\n`],
};

// Each path serves its values in order and repeats the last one.
const linuxHost = (
  files: Record<string, ReadonlyArray<string>>,
  reads = new Map<string, number>(),
  native?: Partial<NativeTelemetryClient.NativeTelemetryClient["Service"]>,
) => {
  return HostResources.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        FileSystem.layerNoop({
          readFileString: (path) => {
            const values = files[path];
            if (!values) {
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "FileSystem",
                  method: "readFileString",
                  pathOrDescriptor: path,
                }),
              );
            }
            const index = reads.get(path) ?? 0;
            reads.set(path, index + 1);
            return Effect.succeed(values[Math.min(index, values.length - 1)]!);
          },
        }),
        Layer.succeed(HostProcess.Platform, "linux"),
        NativeTelemetryClient.layerTest(native),
        layerConfig,
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die("HostResources spawned on linux")),
        ),
      ),
    ),
  );
};

const read = Effect.gen(function* () {
  const host = yield* HostResources.HostResources;
  const fiber = yield* Effect.forkChild(host.read);
  yield* TestClock.adjust("200 millis");
  return yield* Fiber.join(fiber);
});

describe("HostResources.layer", () => {
  it.effect("refreshes the guard heartbeat independently of cached host measurements", () => {
    const heartbeat = (time: number) =>
      JSON.stringify({
        time,
        enforcing: true,
        warnGib: 24,
        hardGib: 32,
        fast: false,
        pressureHold: false,
        exceptions: [],
        cooldowns: {},
        peaks: [],
        events: [],
      });
    return Effect.gen(function* () {
      setup();
      const first = yield* read;
      yield* TestClock.adjust("15 seconds");
      const next = yield* read;
      expect(first.memoryGuard?.time).toBe(100);
      expect(next.memoryGuard?.time).toBe(115);
      expect(next.sampledAt).toBe(first.sampledAt);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          "/test/.local/state/memory-observe/guard-status.json": [heartbeat(100), heartbeat(115)],
        }),
      ),
      Effect.provideService(HostProcess.HomeDirectory, "/test"),
    );
  });

  it.effect("shares Linux PSI and host memory with the pressure stream for 30 seconds", () => {
    const reads = new Map<string, number>();
    return Effect.gen(function* () {
      setup();
      host.load = 3.25;
      host.loadFive = 2.5;
      host.loadFifteen = 1.75;
      const resources = yield* HostResources.HostResources;
      const request = yield* Effect.forkChild(resources.observe);
      yield* TestClock.adjust("200 millis");
      const observation = yield* Fiber.join(request);
      expect(observation.resources.totalMemoryBytes).toBe(GiB);
      expect(observation.resources).toHaveProperty("cpuLoadAverage", {
        oneMinute: 3.25,
        fiveMinutes: 2.5,
        fifteenMinutes: 1.75,
      });
      expect(observation.linux).toMatchObject({
        cpuSomeAvg60: 0.3,
        memoryFullAvg60: 0.7,
        memoryAvailableBytes: 2 * GiB,
        memoryTotalBytes: 4 * GiB,
        rootFreeBytes: 256 * GiB,
        rootInodesFree: 420_000,
      });
      yield* resources.readPressure;
      for (const path of ["/proc/meminfo", "/proc/pressure/cpu", "/proc/pressure/memory"]) {
        expect(reads.get(path)).toBe(1);
      }
      yield* TestClock.adjust("31 seconds");
      yield* resources.readPressure;
      expect(reads.get("/proc/meminfo")).toBe(2);
      expect(reads.get("/proc/pressure/memory")).toBe(2);
    }).pipe(
      Effect.provide(
        linuxHost(
          {
            ...unlimitedCgroup,
            [`${cgroup}/memory.max`]: [`${GiB}\n`],
            "/proc/pressure/cpu": ["some avg10=0.1 avg60=0.3\n"],
            "/proc/pressure/memory": ["some avg10=0.1 avg60=0.2\nfull avg10=0.4 avg60=0.7\n"],
          },
          reads,
        ),
      ),
    );
  });

  it.effect("prefers native Linux CPU, memory and PSI, including the server cgroup caps", () => {
    const reads = new Map<string, number>();
    const nativeReading = {
      version: RESOURCE_MONITOR_PROTOCOL_VERSION,
      type: "memoryPressure" as const,
      requestId: "test",
      level: null,
      verifyProcesses: { sampledAt: 123, starts: [[42, "7198"]] as const },
      linux: {
        cpuSomeAvg60: 0.3,
        memoryFullAvg60: 0.7,
        memorySomeAvg10: 0.1,
        memoryFullAvg10: 0.4,
        ioFullAvg60: 0,
        agentsMemoryFullAvg10: null,
        memoryAvailableBytes: 2 * GiB,
        memoryTotalBytes: 4 * GiB,
        cgroupMemoryAvailableBytes: 500 * MiB,
        cgroupMemoryTotalBytes: GiB,
      },
    };
    return Effect.gen(function* () {
      setup();
      const hostResources = yield* HostResources.HostResources;
      const request = yield* Effect.forkChild(hostResources.observe);
      yield* TestClock.adjust("200 millis");
      const observation = yield* Fiber.join(request);
      expect(observation.resources.cpuCount).toBe(2);
      expect(observation.resources.cpuUtilization).toBeCloseTo(0.5);
      expect(observation.resources.availableMemoryBytes).toBe(500 * MiB);
      expect(observation.resources.totalMemoryBytes).toBe(GiB);
      expect(observation.verifyProcesses).toEqual(nativeReading.verifyProcesses);
      expect(observation.linux).toMatchObject({
        cpuSomeAvg60: 0.3,
        memoryFullAvg60: 0.7,
        memoryAvailableBytes: 2 * GiB,
        memoryTotalBytes: 4 * GiB,
      });
      for (const path of [
        "/proc/stat",
        "/proc/meminfo",
        "/proc/pressure/cpu",
        `${cgroup}/cpu.max`,
        `${cgroup}/memory.max`,
      ]) {
        expect(reads.has(path)).toBe(false);
      }
    }).pipe(
      Effect.provide(
        linuxHost(unlimitedCgroup, reads, {
          readHostResources: (request) =>
            Effect.gen(function* () {
              if (!request?.sampleCpu) return nativeReading;
              const at = yield* Clock.currentTimeMillis;
              return {
                version: RESOURCE_MONITOR_PROTOCOL_VERSION,
                type: "memoryPressure" as const,
                requestId: "test",
                level: null,
                linuxCpu: {
                  count: 4,
                  quota: 2,
                  usage: 1000 * at,
                  idle: 100 + at,
                  total: 200 + 2 * at,
                  ancestors: {},
                },
              };
            }),
        }),
      ),
    );
  });

  it.effect("reports the CPU and memory left in a shared parent of an unlimited server", () =>
    Effect.gen(function* () {
      setup();
      expect(yield* read).toMatchObject({
        cpuCount: 1,
        cpuUtilization: 1,
        totalMemoryBytes: 2 * GiB,
        availableMemoryBytes: 80 * MiB,
      });
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          "/sys/fs/cgroup/t3.slice/cpu.max": ["100000 100000\n"],
          "/sys/fs/cgroup/t3.slice/cpu.stat": ["usage_usec 0\n", "usage_usec 200000\n"],
          "/sys/fs/cgroup/t3.slice/memory.max": [`${2 * GiB}\n`],
          "/sys/fs/cgroup/t3.slice/memory.current": [`${2000 * MiB}\n`],
          "/sys/fs/cgroup/t3.slice/memory.stat": [`inactive_file ${32 * MiB}\n`],
        }),
      ),
    ),
  );

  it.effect("bounds a smaller server by the headroom left after sibling usage", () =>
    Effect.gen(function* () {
      setup();
      expect(yield* read).toMatchObject({
        cpuCount: 2,
        cpuUtilization: 0.75,
        totalMemoryBytes: GiB,
        availableMemoryBytes: 48 * MiB,
      });
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          [`${cgroup}/cpu.max`]: ["200000 100000\n"],
          [`${cgroup}/memory.max`]: [`${GiB}\n`],
          "/sys/fs/cgroup/t3.slice/cpu.max": ["400000 100000\n"],
          "/sys/fs/cgroup/t3.slice/cpu.stat": ["usage_usec 0\n", "usage_usec 700000\n"],
          "/sys/fs/cgroup/t3.slice/memory.max": [`${2 * GiB}\n`],
          "/sys/fs/cgroup/t3.slice/memory.current": [`${2000 * MiB}\n`],
        }),
      ),
    ),
  );

  it.effect("reports the CPU quota and usage of the server's cgroup", () =>
    Effect.gen(function* () {
      setup();
      const snapshot = yield* read;

      // One CPU of quota, 150 ms of it used during the 200 ms sample.
      assert.strictEqual(snapshot.cpuCount, 1);
      assert.strictEqual(snapshot.cpuUtilization, 0.75);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          [`${cgroup}/cpu.max`]: ["100000 100000\n"],
          [`${cgroup}/cpu.stat`]: [
            "usage_usec 5000000\nuser_usec 4000000\nsystem_usec 1000000\n",
            "usage_usec 5150000\nuser_usec 4100000\nsystem_usec 1050000\n",
          ],
        }),
      ),
    ),
  );

  it.effect(
    "measures a raised and then removed CPU quota without the usage from before each change",
    () =>
      Effect.gen(function* () {
        setup();
        expect(yield* read).toMatchObject({ cpuCount: 1, cpuUtilization: 1 });
        yield* TestClock.adjust("30 seconds");

        // 30.2 s at one CPU, then all four CPUs of the new quota used during the 200 ms sample.
        expect(yield* read).toMatchObject({ cpuCount: 4, cpuUtilization: 1 });
        yield* TestClock.adjust("30 seconds");

        // Without a quota, the host was idle until the 200 ms sample.
        expect(yield* read).toMatchObject({ cpuCount: 4, cpuUtilization: 1 });
      }).pipe(
        Effect.provide(
          linuxHost({
            ...unlimitedCgroup,
            "/proc/self/status": ["Cpus_allowed_list:\t0-3\n"],
            "/proc/stat": [
              [0, 0],
              [20, 0],
              [20, 3000],
              [40, 3000],
              [40, 6000],
              [60, 6000],
            ].map(([user, idle]) =>
              [0, 1, 2, 3].map((id) => `cpu${id} ${user} 0 0 ${idle} 0 0 0 0 0 0\n`).join(""),
            ),
            [`${cgroup}/cpu.max`]: [
              "100000 100000\n",
              "100000 100000\n",
              "400000 100000\n",
              "400000 100000\n",
              "max 100000\n",
            ],
            [`${cgroup}/cpu.stat`]: [
              "usage_usec 0\n",
              "usage_usec 200000\n",
              "usage_usec 30200000\n",
              "usage_usec 31000000\n",
            ],
          }),
        ),
      ),
  );

  it.effect("reports memory against the server cgroup's memory.max", () =>
    Effect.gen(function* () {
      setup();
      const snapshot = yield* read;

      assert.strictEqual(snapshot.totalMemoryBytes, GiB);
      // 600 MiB charged, of which 100 MiB is reclaimable page cache.
      assert.strictEqual(snapshot.availableMemoryBytes, GiB - 500 * MiB);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          [`${cgroup}/memory.max`]: [`${GiB}\n`],
        }),
      ),
    ),
  );

  it.effect(
    "applies only shared parent limits when agents run in a slice outside the server's cgroup",
    () =>
      Effect.gen(function* () {
        setup();
        const snapshot = yield* read;

        // The server's own 1 GiB cap does not hold the agents; the 3 GiB above both groups does.
        assert.strictEqual(snapshot.totalMemoryBytes, 3 * GiB);
        assert.strictEqual(snapshot.availableMemoryBytes, GiB);
        // Nor does the used-up CPU of the server's parent; 1.5 of the 6 CPUs above both are used.
        assert.strictEqual(snapshot.cpuCount, 6);
        assert.strictEqual(snapshot.cpuUtilization, 0.25);
      }).pipe(
        Effect.provide(
          linuxHost({
            ...unlimitedCgroup,
            [`${cgroup}/memory.max`]: [`${GiB}\n`],
            "/sys/fs/cgroup/memory.max": [`${3 * GiB}\n`],
            "/sys/fs/cgroup/memory.current": [`${2 * GiB}\n`],
            "/sys/fs/cgroup/t3.slice/cpu.max": ["100000 100000\n"],
            "/sys/fs/cgroup/t3.slice/cpu.stat": ["usage_usec 0\n", "usage_usec 200000\n"],
            "/sys/fs/cgroup/cpu.max": ["600000 100000\n"],
            "/sys/fs/cgroup/cpu.stat": ["usage_usec 0\n", "usage_usec 300000\n"],
          }).pipe(
            Layer.provide(
              Layer.succeed(AgentScope.AgentScope, {
                ...AgentScope.AgentScope.defaultValue(),
                controlGroups: Effect.succeed({ slice: "/t3-agents.slice", scopes: [] }),
              }),
            ),
          ),
        ),
      ),
  );

  it.effect("keeps host values when the cgroup has no limits", () =>
    Effect.gen(function* () {
      setup(0.25);
      const snapshot = yield* read;

      assert.strictEqual(snapshot.cpuCount, 8);
      assert.closeTo(snapshot.cpuUtilization ?? Number.NaN, 0.25, 1e-9);
      assert.strictEqual(snapshot.availableMemoryBytes, 2 * GiB);
    }).pipe(Effect.provide(linuxHost(unlimitedCgroup))),
  );

  it.effect("measures a nearly full disk whose transfer size is larger than its blocks", () =>
    Effect.gen(function* () {
      setup();
      host.disk = { bavail: GiB / 4096, blocks: (100 * GiB) / 4096, bsize: MiB, frsize: 4096 };
      const snapshot = yield* read;
      const pressure = yield* (yield* HostResources.HostResources).readPressure;

      expect(snapshot).toMatchObject({ diskFreeBytes: GiB, diskTotalBytes: 100 * GiB });
      expect(pressure.disk).toBe("severe");
    }).pipe(Effect.provide(linuxHost(unlimitedCgroup))),
  );

  it.effect("reports deduplicated local storage disks sorted with symlinked T3 storage first", () =>
    Effect.gen(function* () {
      setup();
      const config = yield* Config.ServerConfig;
      const workDisk = { bavail: 750 * 1024 * 1024, blocks: 1500 * 1024 * 1024, bsize: 1024 };
      host.disksByPath = {
        "/": { bavail: 20 * 1024 * 1024, blocks: 100 * 1024 * 1024, bsize: 1024 },
        "/work": workDisk,
        [config.baseDir]: workDisk,
        "/run/media/theo/Backup": {
          bavail: 1000 * 1024 * 1024,
          blocks: 2000 * 1024 * 1024,
          bsize: 1024,
        },
      };
      host.realPaths = {
        [config.baseDir]: "/work/.t3",
        [config.worktreesDir]: "/work/.t3/worktrees",
      };
      const mountInfo = [
        "34 48 0:30 / /run rw,nosuid,nodev - tmpfs tmpfs rw",
        "48 1 252:0 / / rw,relatime - ext4 /dev/mapper/vg-root rw",
        "54 48 259:2 / /boot rw,relatime - ext4 /dev/nvme0n1p2 rw",
        "67 48 252:4 / /work rw,noatime - xfs /dev/mapper/vg-work rw",
        "410 48 259:3 / /run/media/theo/Backup rw,noatime - exfat /dev/nvme1n1p1 rw",
        "440 48 0:70 / /windows/c rw,noatime - 9p drvfs rw,aname=drvfs;path=C:\\;symlinkroot=/windows/",
      ].join("\n");

      const snapshot = yield* read.pipe(
        Effect.provide(linuxHost({ ...unlimitedCgroup, "/proc/self/mountinfo": [mountInfo] })),
      );

      expect(snapshot.disks).toEqual([
        { mount: "/work", freeBytes: 750 * GiB, totalBytes: 1500 * GiB, isT3Storage: true },
        { mount: "/run/media/theo/Backup", freeBytes: 1000 * GiB, totalBytes: 2000 * GiB },
        { mount: "/windows/c", freeBytes: 256 * GiB, totalBytes: 512 * GiB, isWslDrive: true },
        { mount: "/", freeBytes: 20 * GiB, totalBytes: 100 * GiB },
      ]);
    }).pipe(Effect.provide(layerConfig)),
  );

  it.effect("bounds total in-flight native FS probes when realpath and statfs stall", () =>
    Effect.gen(function* () {
      setup();
      host.hangRealPath = true;
      host.hangStatfs = true;
      const hostResources = yield* HostResources.HostResources;
      const first = yield* Effect.forkChild(hostResources.read);
      yield* TestClock.adjust("200 millis");
      yield* TestClock.adjust("3 seconds");
      const snapshot = yield* Fiber.join(first);
      expect(snapshot.cpuCount).toBe(8);
      // Primary T3 paths (2) + optional discovery (1) stay strictly below libuv's 4-worker default.
      expect(host.statfsCalls).toBe(3);
      expect(host.realpathCalls + host.statfsCalls).toBeLessThanOrEqual(3);
      yield* TestClock.adjust("6 seconds");
      const second = yield* Effect.forkChild(hostResources.read);
      yield* TestClock.adjust("200 millis");
      yield* Fiber.join(second);
      expect(host.statfsCalls).toBe(3);
      expect(host.realpathCalls + host.statfsCalls).toBeLessThanOrEqual(3);
    }).pipe(
      Effect.ensuring(Effect.sync(setup)),
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          "/proc/self/mountinfo": ["48 1 252:0 / / rw,relatime - ext4 /dev/mapper/vg-root rw"],
        }),
      ),
    ),
  );

  it.effect("keeps T3 pressure readable while discovery mounts are pending or stalled", () =>
    Effect.gen(function* () {
      setup();
      host.worktreesDisk = { bavail: 4 * 1024 * 1024, blocks: 2048 * 1024 * 1024, bsize: 512 };
      host.deferredStatfs.set("/", () => {});
      host.hungStatfsPaths = new Set(["/mnt/stalled-1", "/mnt/stalled-2"]);
      const rootStarted = yield* Deferred.make<void>();
      const stalledStarted = yield* Deferred.make<void>();
      host.onStatfsStart = (path) => {
        if (path === "/") Deferred.doneUnsafe(rootStarted, Exit.void);
        if (path === "/mnt/stalled-1") Deferred.doneUnsafe(stalledStarted, Exit.void);
      };
      const hostResources = yield* HostResources.HostResources;
      const sampleFiber = yield* Effect.forkChild(hostResources.read);
      yield* TestClock.adjust("200 millis");
      yield* Deferred.await(rootStarted);
      // Even while discovery is actively probing `/`, primary slots stay reserved for `readPressure`.
      const overlappingPressure = yield* hostResources.readPressure;
      expect(overlappingPressure).toMatchObject({ disk: "severe", diskFreeBytes: 2 * GiB });
      host.deferredStatfs.get("/")?.();
      yield* Deferred.await(stalledStarted);
      yield* TestClock.adjust("2 seconds");
      const snapshot = yield* Fiber.join(sampleFiber);
      expect(snapshot.diskFreeBytes).toBe(2 * GiB);
      expect(snapshot.disks).toEqual([
        { mount: "/", freeBytes: 256 * GiB, totalBytes: 512 * GiB, isT3Storage: true },
      ]);
      const pressure = yield* hostResources.readPressure;
      expect(pressure).toMatchObject({ disk: "severe", diskFreeBytes: 2 * GiB });
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          "/proc/self/mountinfo": [
            [
              "48 1 252:0 / / rw,relatime - ext4 /dev/mapper/vg-root rw",
              "50 48 259:1 / /mnt/stalled-1 rw,relatime - ext4 /dev/nvme1n1p1 rw",
              "51 48 259:2 / /mnt/stalled-2 rw,relatime - ext4 /dev/nvme2n1p1 rw",
            ].join("\n"),
          ],
        }),
      ),
    ),
  );

  it.effect("bounds total optional disk probing to one shared deadline across slow mounts", () =>
    Effect.gen(function* () {
      setup();
      const slowMounts = Array.from({ length: 8 }, (_, index) => `/mnt/slow-${index + 1}`);
      for (const mount of slowMounts) host.deferredStatfs.set(mount, () => {});
      const started1 = yield* Deferred.make<void>();
      const started2 = yield* Deferred.make<void>();
      const started3 = yield* Deferred.make<void>();
      host.onStatfsStart = (path) => {
        if (path === "/mnt/slow-1") Deferred.doneUnsafe(started1, Exit.void);
        if (path === "/mnt/slow-2") Deferred.doneUnsafe(started2, Exit.void);
        if (path === "/mnt/slow-3") Deferred.doneUnsafe(started3, Exit.void);
      };
      const hostResources = yield* HostResources.HostResources;
      const fiber = yield* Effect.forkChild(hostResources.read);
      yield* TestClock.adjust("200 millis");
      yield* Deferred.await(started1);
      yield* TestClock.adjust("700 millis");
      host.deferredStatfs.get("/mnt/slow-1")?.();
      yield* Deferred.await(started2);
      yield* TestClock.adjust("700 millis");
      host.deferredStatfs.get("/mnt/slow-2")?.();
      yield* Deferred.await(started3);
      yield* TestClock.adjust("100 millis");
      const snapshot = yield* Fiber.join(fiber);
      host.deferredStatfs.get("/mnt/slow-3")?.();
      expect(snapshot.cpuCount).toBe(8);
      expect(snapshot.disks?.map((disk) => disk.mount)).toEqual([
        "/",
        "/mnt/slow-1",
        "/mnt/slow-2",
      ]);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          "/proc/self/mountinfo": [
            [
              "48 1 252:0 / / rw,relatime - ext4 /dev/mapper/vg-root rw",
              ...Array.from(
                { length: 8 },
                (_, index) =>
                  `${50 + index} 48 259:${index + 1} / /mnt/slow-${index + 1} rw,relatime - ext4 /dev/nvme${index + 1}n1p1 rw`,
              ),
            ].join("\n"),
          ],
        }),
      ),
    ),
  );

  it.effect(
    "runs Windows PowerShell by absolute system path when native drive discovery is unavailable",
    () =>
      Effect.gen(function* () {
        setup();
        const commands: Array<string> = [];
        const winLayer = HostResources.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              FileSystem.layerNoop({}),
              Layer.succeed(HostProcess.Platform, "win32"),
              Layer.succeed(HostProcess.Environment, { SystemRoot: "D:\\WinSys" }),
              Layer.succeed(WindowsFixedDrives.NativeModulePath, null),
              NativeTelemetryClient.layerTest(),
              layerConfig,
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make((command) => {
                  if (command._tag === "StandardCommand") commands.push(command.command);
                  return Effect.fail(
                    PlatformError.systemError({
                      _tag: "NotFound",
                      module: "ChildProcess",
                      method: "spawn",
                    }),
                  );
                }),
              ),
            ),
          ),
        );
        yield* read.pipe(Effect.provide(winLayer));
        expect(commands).toEqual([
          String.raw`D:\WinSys\System32\WindowsPowerShell\v1.0\powershell.exe`,
        ]);
      }),
  );

  it.effect("discovers Windows fixed drives via native worker without spawning PowerShell", () =>
    Effect.gen(function* () {
      setup();
      const config = yield* Config.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "win-fixed-drives-" });
      const fakeKoffiPath = `${dir}/fake-koffi.cjs`;
      yield* fs.writeFileString(
        fakeKoffiPath,
        `
module.exports = {
  out: (type) => type,
  pointer: (type) => type,
  load() {
    return {
      func(_cc, name) {
        if (name === "GetLogicalDrives") return () => (1 << 2) | (1 << 3) | (1 << 4) | (1 << 5);
        if (name === "GetDriveTypeW") return (root) => (root === "E:\\\\" ? 2 : 3);
        if (name === "GetVolumeInformationW") {
          return (root, buf) => {
            if (root === "F:\\\\") return 0;
            const label = root === "C:\\\\" ? "System" : "";
            buf.write(label + "\\0", 0, "utf16le");
            return 1;
          };
        }
        throw new Error("Unexpected Win32 call: " + name);
      },
    };
  },
};
`,
      );
      host.realPaths = {
        [config.baseDir]: "C:\\t3-state",
        [config.worktreesDir]: "C:\\t3-state\\worktrees",
      };
      host.disksByPath["C:\\"] = { bavail: 100, blocks: 500, bsize: 1024 };
      host.disksByPath["D:\\"] = { bavail: 200, blocks: 1000, bsize: 1024 };
      const commands: Array<string> = [];
      const winLayer = HostResources.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            FileSystem.layerNoop({}),
            Layer.succeed(HostProcess.Platform, "win32"),
            Layer.succeed(HostProcess.Environment, { SystemRoot: "C:\\Windows" }),
            Layer.succeed(WindowsFixedDrives.NativeModulePath, fakeKoffiPath),
            Layer.succeed(WindowsFixedDrives.NativeWorkerGate, { inFlight: false }),
            NativeTelemetryClient.layerTest(),
            Layer.succeed(Config.ServerConfig, config),
            Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make((command) => {
                if (command._tag === "StandardCommand") commands.push(command.command);
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "ChildProcess",
                    method: "spawn",
                  }),
                );
              }),
            ),
          ),
        ),
      );
      const snapshot = yield* read.pipe(Effect.provide(winLayer));
      expect(commands).toEqual([]);
      expect(snapshot.disks).toEqual([
        {
          mount: "C:\\",
          label: "System",
          freeBytes: 100 * 1024,
          totalBytes: 500 * 1024,
          isT3Storage: true,
        },
        { mount: "D:\\", freeBytes: 200 * 1024, totalBytes: 1000 * 1024 },
      ]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(layerConfig, NodeServices.layer))),
  );
});

describe("host mount parsers", () => {
  it("parses Linux mountinfo, filtering pseudo/boot/loop mounts and deduplicating bind, btrfs, and WSL mounts", () => {
    const mountInfo = [
      "34 48 0:30 / /run rw,nosuid - tmpfs tmpfs rw",
      "48 1 252:0 / / rw,relatime - ext4 /dev/mapper/ubuntu--vg-root rw",
      "54 48 259:2 / /boot rw,relatime - ext4 /dev/nvme0n1p2 rw",
      "60 48 7:0 / /snap/core/1 ro,nodev - squashfs /dev/loop0 ro",
      "62 48 8:16 / /mnt/readonly ro,relatime - ext4 /dev/sdb1 ro",
      "67 48 252:4 / /work rw,noatime - xfs /dev/mapper/ubuntu--vg-work rw",
      "395 48 252:4 /.t3 /home/theo/.t3 rw,noatime - xfs /dev/mapper/ubuntu--vg-work rw",
      "410 48 0:45 / /run/media/theo/My\\040Drive rw,relatime - exfat /dev/sdc1 rw",
      "420 48 0:51 /@ /mnt/btrfs rw,relatime - btrfs /dev/nvme1n1p1 rw",
      "421 48 0:52 /@home /mnt/btrfs/home rw,relatime - btrfs /dev/nvme1n1p1 rw",
      "430 48 0:60 / /tank/projects rw,noatime - zfs tank/projects rw",
      "440 48 0:70 / /mnt/c rw,noatime - 9p drvfs rw,aname=drvfs;path=C:\\;symlinkroot=/mnt/",
      "441 48 0:70 /Users /mnt/win-users rw,noatime - 9p drvfs rw,aname=drvfs;path=C:\\;symlinkroot=/mnt/",
    ].join("\n");

    expect(
      HostResources.parseLinuxMounts(mountInfo, ["/home/theo/.t3", "/home/theo/.t3/worktrees"]),
    ).toEqual([
      { mount: "/", isT3Storage: false },
      { mount: "/work", isT3Storage: true },
      { mount: "/run/media/theo/My Drive", isT3Storage: false },
      { mount: "/mnt/btrfs", isT3Storage: false },
      { mount: "/mnt/c", isT3Storage: false, isWslDrive: true },
    ]);
  });

  it("parses macOS mount output, collapsing APFS containers and ignoring nobrowse/network mounts", () => {
    const mountOutput = [
      "/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)",
      "devfs on /dev (devfs, local, nobrowse)",
      "/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse, protect, root data)",
      "/dev/disk3s7 on /Volumes/SharedPool (apfs, local, journaled)",
      "/dev/disk5s1 on /Volumes/Samsung T7 (apfs, local, nodev, nosuid, journaled)",
      "/dev/disk7s1 on /Volumes/Firefox (apfs, local, nodev, nosuid, read-only, noowners)",
      "//user@nas/share on /Volumes/NAS (smbfs, nodev, nosuid, mounted by user)",
    ].join("\n");

    expect(
      HostResources.parseDarwinMounts(mountOutput, [
        "/System/Volumes/Data/Users/theo/.t3",
        "/Volumes/Samsung T7/worktrees",
      ]),
    ).toEqual([
      { mount: "/", isT3Storage: true },
      { mount: "/Volumes/Samsung T7", label: "Samsung T7", isT3Storage: true },
    ]);
  });
});

const quiet: HostResources.PressureSample = {
  memorySome: 0,
  memoryFull: 0,
  agentsMemoryFull: 0,
  memoryAvailableShare: 0.6,
  darwinMemoryLevel: null,
  cpuSome: 0,
  ioFull: 0,
  loadPerCpu: null,
  cpuIdle: null,
  diskFreeBytes: 500 * GiB,
  diskTotalBytes: 1000 * GiB,
};
const unread: HostResources.PressureSample = {
  memorySome: null,
  memoryFull: null,
  agentsMemoryFull: null,
  memoryAvailableShare: null,
  darwinMemoryLevel: null,
  cpuSome: null,
  ioFull: null,
  loadPerCpu: null,
  cpuIdle: null,
  diskFreeBytes: null,
  diskTotalBytes: null,
};
const levels = (overrides: Partial<HostResources.PressureLevels>) => ({
  ...HostResources.CALM,
  ...overrides,
});

describe("pressure levels", () => {
  it.each([
    { name: "a quiet host", previous: {}, sample: quiet, expected: {} },
    {
      name: "throttled agents, as in the 4 h freeze",
      previous: {},
      sample: { ...quiet, memorySome: 30, memoryFull: 3, agentsMemoryFull: 85 },
      expected: { memory: "severe" },
    },
    {
      name: "brief memory stalls",
      previous: {},
      sample: { ...quiet, memorySome: 12, memoryAvailableShare: 0.05 },
      expected: { memory: "elevated" },
    },
    {
      name: "macOS critical memory pressure",
      previous: {},
      sample: { ...unread, darwinMemoryLevel: 4 },
      expected: { memory: "severe" },
    },
    {
      name: "work waiting for a CPU most of the last minute",
      previous: {},
      sample: { ...quiet, cpuSome: 70 },
      expected: { cpu: "severe" },
    },
    {
      name: "a load average three times the CPUs, without PSI",
      previous: {},
      sample: { ...unread, loadPerCpu: 3.2, cpuIdle: 0.02 },
      expected: { cpu: "severe" },
    },
    {
      name: "a load average three times the CPUs while they sit mostly idle",
      previous: {},
      sample: { ...unread, loadPerCpu: 3.2, cpuIdle: 0.85 },
      expected: {},
    },
    {
      name: "storage stalling every task",
      previous: {},
      sample: { ...quiet, ioFull: 12 },
      expected: { io: "elevated" },
    },
    {
      name: "a disk under 5 GiB free",
      previous: {},
      sample: { ...quiet, diskFreeBytes: 4 * GiB },
      expected: { disk: "severe" },
    },
    {
      name: "a sample where nothing could be read",
      previous: { memory: "severe", cpu: "elevated", io: "elevated", disk: "severe" },
      sample: unread,
      expected: { memory: "severe", cpu: "elevated", io: "elevated", disk: "severe" },
    },
  ] as const)("reads $name", ({ previous, sample, expected }) => {
    expect(HostResources.nextPressureLevels(levels(previous), sample)).toEqual(levels(expected));
  });

  it("does not say memory is slowing agents while only a job outside T3 stalls at its own limit", () => {
    // Host-wide `full` tracks one cgroup throttled at its own limit while the agents never wait.
    const sample = { ...quiet, memorySome: 35, memoryFull: 33, agentsMemoryFull: 0 };
    expect(HostResources.nextPressureLevels(levels({}), sample).memory).not.toBe("severe");
  });

  it("does not call the CPU overloaded while only a job outside T3 waits on its own cpu.max", () => {
    // Host CPU PSI counts tasks held back by one cgroup's quota while most cores sit idle.
    const capped = { ...quiet, cpuSome: 59.5, cpuIdle: 0.78 };
    expect(HostResources.nextPressureLevels(levels({}), capped).cpu).toBe("none");
    expect(HostResources.nextPressureLevels(levels({ cpu: "severe" }), capped).cpu).toBe("none");
  });
});

describe("HostResources pressure on Linux", () => {
  const scope = "/agents/owned/t3code-claude-0123abcd.scope";
  const pressured = (overrides: Record<string, ReadonlyArray<string>>) =>
    linuxHost({
      "/proc/pressure/memory": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
      "/proc/pressure/cpu": ["some avg10=90.00 avg60=75.00\nfull avg10=0.00 avg60=0.00\n"],
      "/proc/pressure/io": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
      "/sys/fs/cgroup/agents/memory.pressure": ["some avg10=0.00\nfull avg10=0.00\n"],
      [`/sys/fs/cgroup${scope}/memory.current`]: [`${900 * MiB}\n`],
      [`/sys/fs/cgroup${scope}/cpu.stat`]: ["usage_usec 0\n", "usage_usec 15000000\n"],
      ...overrides,
    }).pipe(
      Layer.provide(
        Layer.succeed(AgentScope.AgentScope, {
          ...AgentScope.AgentScope.defaultValue(),
          controlGroups: Effect.succeed({
            slice: "/agents",
            scopes: [{ path: scope, threadId: "thread-1", agent: "claude" }],
          }),
        }),
      ),
    );

  // A level CPU PSI would raise is checked against CPU time, read twice 200 ms apart at first.
  const readPressure = Effect.gen(function* () {
    const fiber = yield* Effect.forkChild((yield* HostResources.HostResources).readPressure);
    yield* TestClock.adjust("200 millis");
    return yield* Fiber.join(fiber);
  });

  it.effect("names the agents using the most CPU while work waits for one", () =>
    Effect.gen(function* () {
      setup(0.98);
      host.load = 10.74;
      const hostResources = yield* HostResources.HostResources;
      const samples = yield* Stream.take(hostResources.pressure, 2).pipe(
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* TestClock.adjust("31 seconds");
      const [first, second] = yield* Fiber.join(samples);
      expect(first).toMatchObject({
        cpu: "severe",
        memory: "none",
        disk: "none",
        measurements: {
          memoryUsedBytes: 2 * GiB,
          memoryTotalBytes: 4 * GiB,
          cpuLoadOne: 10.7,
          cpuCount: 8,
          cpuWaitingPercent: 75,
          ioStalledPercent: 0,
        },
      });
      // One reading cannot tell CPU use; the next one, 15 s of CPU in 30 s, can.
      expect(first?.heaviestAgents).toEqual([]);
      expect(second?.heaviestAgents).toEqual([
        { threadId: "thread-1", agent: "claude", memoryBytes: 960 * MiB, cpuCores: 0.5 },
      ]);
    }).pipe(Effect.provide(pressured(unlimitedCgroup))),
  );

  it.effect("stamps when each severe episode began, so a new one is told apart", () =>
    Effect.gen(function* () {
      setup(0.98);
      const starts: Array<number | undefined> = [];
      for (let sample = 0; sample < 4; sample++) {
        yield* TestClock.adjust("31 seconds");
        starts.push((yield* readPressure).severeSince?.cpu);
      }
      expect(starts).toEqual([31_200, 31_200, undefined, 124_800]);
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": [
            "some avg10=90.00 avg60=75.00\nfull avg10=0.00 avg60=0.00\n",
            "some avg10=90.00 avg60=75.00\nfull avg10=0.00 avg60=0.00\n",
            "some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n",
            "some avg10=90.00 avg60=75.00\nfull avg10=0.00 avg60=0.00\n",
          ],
        }),
      ),
    ),
  );

  it.effect("starts a new episode after a gap nobody sampled", () =>
    Effect.gen(function* () {
      setup(0.98);
      yield* TestClock.adjust("5 seconds");
      const first = (yield* readPressure).severeSince?.cpu;
      yield* TestClock.adjust("90 seconds");
      const afterGap = (yield* readPressure).severeSince?.cpu;
      expect([first, afterGap]).toEqual([5_200, 95_400]);
    }).pipe(Effect.provide(pressured({}))),
  );

  it.effect("ignores CPU pressure from a cgroup outside T3 while the CPUs sit mostly idle", () =>
    Effect.gen(function* () {
      setup(0.25);
      const first = yield* readPressure;
      expect(first.cpu).toBe("none");
      expect(first.measurements).toBeUndefined();
      yield* TestClock.adjust("5 seconds");
      expect((yield* readPressure).cpu).toBe("none");
    }).pipe(Effect.provide(pressured(unlimitedCgroup))),
  );

  // A 2-CPU limit on an 8-CPU host: /proc/stat is the host's and stays mostly idle.
  it.effect.each([
    { capped: "the server's own cgroup", at: cgroup },
    { capped: "a cgroup above the server's unlimited one", at: "/sys/fs/cgroup/t3.slice" },
  ])("keeps the CPU warning while $capped is the one at its cpu.max", ({ at }) =>
    Effect.gen(function* () {
      setup(0.25);
      expect((yield* readPressure).cpu).toBe("severe");
      yield* TestClock.adjust("5 seconds");
      expect((yield* readPressure).cpu).toBe("severe");
    }).pipe(
      Effect.provide(
        pressured({
          ...unlimitedCgroup,
          [`${at}/cpu.max`]: ["200000 100000\n"],
          // Both CPUs of quota used: 0.4 s in the first 200 ms, 10 s in the next 5 s.
          [`${at}/cpu.stat`]: ["usage_usec 0\n", "usage_usec 400000\n", "usage_usec 10400000\n"],
        }),
      ),
    ),
  );

  it.effect("reports low memory for stalled agents only when they are close to a limit", () =>
    Effect.gen(function* () {
      expect((yield* readPressure).memory).toBe("none");
      expect((yield* readPressure).memory).toBe("severe");
      // Room in the agents slice, but not under its parent's tighter cap.
      expect((yield* readPressure).memory).toBe("severe");
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/meminfo": ["MemTotal: 120000000 kB\nMemAvailable: 88000000 kB\n"],
          "/sys/fs/cgroup/agents/memory.pressure": ["full avg10=24.76\n"],
          "/sys/fs/cgroup/agents/memory.high": [`${100 * GiB}\n`],
          "/sys/fs/cgroup/agents/memory.max": [`${110 * GiB}\n`],
          "/sys/fs/cgroup/agents/memory.current": [`${99 * GiB}\n`],
          "/sys/fs/cgroup/agents/memory.stat": [
            `inactive_file ${75 * GiB}\n`,
            `inactive_file ${GiB}\n`,
            `inactive_file ${75 * GiB}\n`,
          ],
          "/sys/fs/cgroup/memory.high": ["max\n", "max\n", `${36 * GiB}\n`],
          "/sys/fs/cgroup/memory.current": [`${35 * GiB}\n`],
        }),
      ),
    ),
  );

  it.effect("leaves reclaimable file cache and slab out of an agent's memory", () =>
    Effect.gen(function* () {
      const pressure = yield* readPressure;
      expect(pressure.memory).toBe("severe");
      expect(pressure.heaviestAgents).toHaveLength(1);
      expect(pressure.heaviestAgents[0]?.memoryBytes).toBeLessThan(GiB);
    }).pipe(
      Effect.provide(
        pressured({
          "/sys/fs/cgroup/agents/memory.pressure": ["full avg10=60.00\n"],
          [`/sys/fs/cgroup${scope}/memory.current`]: [`${4500 * MiB}\n`],
          [`/sys/fs/cgroup${scope}/memory.stat`]: [
            `anon ${180 * MiB}\ninactive_file ${3900 * MiB}\nslab_reclaimable ${370 * MiB}\n`,
          ],
        }),
      ),
    ),
  );

  it.effect("keeps an agent's own memory when its cache shrinks between the two reads", () =>
    Effect.gen(function* () {
      const pressure = yield* readPressure;
      expect(pressure.heaviestAgents).toMatchObject([{ memoryBytes: 640 * MiB }]);
    }).pipe(
      Effect.provide(
        pressured({
          "/sys/fs/cgroup/agents/memory.pressure": ["full avg10=60.00\n"],
          [`/sys/fs/cgroup${scope}/memory.current`]: [`${700 * MiB}\n`],
          [`/sys/fs/cgroup${scope}/memory.stat`]: [`anon ${640 * MiB}\nactive_file ${2 * GiB}\n`],
        }),
      ),
    ),
  );

  // Host I/O PSI counts threads parked on io_uring as stalled while the disk is idle.
  it.effect("grades the agents' I/O pressure, not the host's", () =>
    Effect.gen(function* () {
      setup();
      expect((yield* readPressure).io).toBe("none");
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/pressure/io": ["some avg10=66.00 avg60=67.00\nfull avg10=63.00 avg60=61.00\n"],
          "/sys/fs/cgroup/agents/io.pressure": ["some avg10=0.00\nfull avg10=0.00\n"],
        }),
      ),
    ),
  );

  // Docker without systemd: no agents slice, and /proc/pressure is the whole host's.
  it.effect("grades a container's own memory and I/O pressure, not the host's", () =>
    Effect.gen(function* () {
      setup();
      const pressure = yield* (yield* HostResources.HostResources).readPressure;
      expect(pressure).toMatchObject({ memory: "none", io: "none" });
    }).pipe(
      Effect.provide(
        linuxHost({
          "/proc/self/cgroup": ["0::/\n"],
          "/proc/pressure/memory": ["some avg10=4.70 avg60=4.00\nfull avg10=2.80 avg60=2.40\n"],
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/pressure/io": ["some avg10=66.00 avg60=67.00\nfull avg10=63.00 avg60=61.00\n"],
          "/sys/fs/cgroup/io.pressure": [
            "some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n",
          ],
          "/sys/fs/cgroup/memory.pressure": [
            "some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n",
          ],
          "/sys/fs/cgroup/memory.max": [`${192 * GiB}\n`],
          "/sys/fs/cgroup/memory.current": [`${18 * GiB}\n`],
        }),
      ),
    ),
  );

  // WSL2 without systemd: no agents slice, the server in the root cgroup, and host PSI rising
  // for a job outside T3 while most memory is available.
  it.effect("does not report low memory from host PSI while most memory is available", () =>
    Effect.gen(function* () {
      expect((yield* (yield* HostResources.HostResources).readPressure).memory).toBe("none");
    }).pipe(
      Effect.provide(
        linuxHost({
          "/proc/self/cgroup": ["0::/\n"],
          "/proc/pressure/memory": ["some avg10=14.00 avg60=6.40\nfull avg10=11.70 avg60=6.30\n"],
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/pressure/io": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/meminfo": ["MemTotal: 28311552 kB\nMemAvailable: 22020096 kB\n"],
          "/sys/fs/cgroup/memory.pressure": [
            "some avg10=14.00 avg60=6.40\nfull avg10=11.70 avg60=6.30\n",
          ],
        }),
      ),
    ),
  );

  // Native Linux systemd service without an agents slice or cgroup memory cap: transient service
  // memory PSI spikes must still check host MemAvailable.
  it.effect("does not report low memory for an unconstrained systemd service with free RAM", () =>
    Effect.gen(function* () {
      expect((yield* (yield* HostResources.HostResources).readPressure).memory).toBe("none");
    }).pipe(
      Effect.provide(
        linuxHost({
          "/proc/self/cgroup": ["0::/system.slice/t3code.service\n"],
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/pressure/io": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/meminfo": ["MemTotal: 62914560 kB\nMemAvailable: 37748736 kB\n"],
          "/sys/fs/cgroup/system.slice/t3code.service/memory.pressure": [
            "some avg10=14.00 avg60=6.40\nfull avg10=11.70 avg60=6.30\n",
          ],
          "/sys/fs/cgroup/system.slice/t3code.service/memory.max": ["max\n"],
          "/sys/fs/cgroup/system.slice/t3code.service/memory.high": ["max\n"],
          "/sys/fs/cgroup/system.slice/memory.max": ["max\n"],
          "/sys/fs/cgroup/system.slice/memory.high": ["max\n"],
        }),
      ),
    ),
  );

  it.effect("still reports low memory when an ancestor cgroup memory limit is nearly full", () =>
    Effect.gen(function* () {
      expect((yield* (yield* HostResources.HostResources).readPressure).memory).toBe("severe");
    }).pipe(
      Effect.provide(
        linuxHost({
          "/proc/self/cgroup": ["0::/system.slice/t3code.service\n"],
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/pressure/io": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/meminfo": ["MemTotal: 62914560 kB\nMemAvailable: 37748736 kB\n"],
          "/sys/fs/cgroup/system.slice/t3code.service/memory.pressure": [
            "some avg10=14.00 avg60=6.40\nfull avg10=11.70 avg60=6.30\n",
          ],
          "/sys/fs/cgroup/system.slice/t3code.service/memory.max": ["max\n"],
          "/sys/fs/cgroup/system.slice/memory.max": [`${8 * GiB}\n`],
          "/sys/fs/cgroup/system.slice/memory.current": [`${8000 * MiB}\n`],
          "/sys/fs/cgroup/system.slice/memory.stat": [`inactive_file ${100 * MiB}\n`],
        }),
      ),
    ),
  );

  it.effect("reports low memory for an unconstrained systemd service when host RAM is low", () =>
    Effect.gen(function* () {
      expect((yield* (yield* HostResources.HostResources).readPressure).memory).toBe("severe");
    }).pipe(
      Effect.provide(
        linuxHost({
          "/proc/self/cgroup": ["0::/system.slice/t3code.service\n"],
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/pressure/io": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/meminfo": ["MemTotal: 62914560 kB\nMemAvailable: 3145728 kB\n"],
          "/sys/fs/cgroup/system.slice/t3code.service/memory.pressure": [
            "some avg10=14.00 avg60=6.40\nfull avg10=11.70 avg60=6.30\n",
          ],
          "/sys/fs/cgroup/system.slice/t3code.service/memory.max": ["max\n"],
          "/sys/fs/cgroup/system.slice/memory.max": ["max\n"],
        }),
      ),
    ),
  );

  it.effect(
    "does not report low memory for a memory-capped container whose usage is reclaimable cache",
    () =>
      Effect.gen(function* () {
        expect((yield* (yield* HostResources.HostResources).readPressure).memory).toBe("none");
      }).pipe(
        Effect.provide(
          linuxHost({
            "/proc/self/cgroup": ["0::/\n"],
            "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
            "/proc/pressure/io": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
            "/proc/meminfo": ["MemTotal: 62914560 kB\nMemAvailable: 37748736 kB\n"],
            "/sys/fs/cgroup/memory.pressure": [
              "some avg10=14.00 avg60=6.40\nfull avg10=11.70 avg60=6.30\n",
            ],
            "/sys/fs/cgroup/memory.max": [`${8 * GiB}\n`],
            "/sys/fs/cgroup/memory.current": [`${8000 * MiB}\n`],
            "/sys/fs/cgroup/memory.stat": [`inactive_file ${5 * GiB}\n`],
          }),
        ),
      ),
  );

  it.effect("reports low memory for a container near memory.max even when host RAM is free", () =>
    Effect.gen(function* () {
      expect((yield* (yield* HostResources.HostResources).readPressure).memory).toBe("severe");
    }).pipe(
      Effect.provide(
        linuxHost({
          "/proc/self/cgroup": ["0::/\n"],
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/pressure/io": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/meminfo": ["MemTotal: 62914560 kB\nMemAvailable: 50331648 kB\n"],
          "/sys/fs/cgroup/memory.pressure": [
            "some avg10=14.00 avg60=6.40\nfull avg10=11.70 avg60=6.30\n",
          ],
          "/sys/fs/cgroup/memory.max": [`${4 * GiB}\n`],
          "/sys/fs/cgroup/memory.current": [`${3950 * MiB}\n`],
          "/sys/fs/cgroup/memory.stat": [`inactive_file ${100 * MiB}\n`],
        }),
      ),
    ),
  );

  it.effect("reports low memory when a capped cgroup cannot read memory.current", () =>
    Effect.gen(function* () {
      expect((yield* (yield* HostResources.HostResources).readPressure).memory).toBe("severe");
    }).pipe(
      Effect.provide(
        linuxHost({
          "/proc/self/cgroup": ["0::/\n"],
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/pressure/io": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/meminfo": ["MemTotal: 62914560 kB\nMemAvailable: 50331648 kB\n"],
          "/sys/fs/cgroup/memory.pressure": [
            "some avg10=14.00 avg60=6.40\nfull avg10=11.70 avg60=6.30\n",
          ],
          "/sys/fs/cgroup/memory.max": [`${4 * GiB}\n`],
        }),
      ),
    ),
  );

  it.effect(
    "does not report low memory on a hybrid cgroup systemd service without an agents slice when RAM is free",
    () =>
      Effect.gen(function* () {
        expect((yield* (yield* HostResources.HostResources).readPressure).memory).toBe("none");
      }).pipe(
        Effect.provide(
          linuxHost({
            "/proc/self/mountinfo": [
              [
                "30 29 0:26 / /sys/fs/cgroup/memory rw,relatime - cgroup cgroup rw,memory",
                "31 29 0:27 / /sys/fs/cgroup/unified rw,relatime - cgroup2 cgroup2 rw,nsdelegate",
              ].join("\n"),
            ],
            "/proc/self/cgroup": ["0::/system.slice/t3code.service\n"],
            "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
            "/proc/pressure/io": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
            "/proc/meminfo": ["MemTotal: 62914560 kB\nMemAvailable: 37748736 kB\n"],
            "/sys/fs/cgroup/unified/system.slice/t3code.service/memory.pressure": [
              "some avg10=14.00 avg60=6.40\nfull avg10=11.70 avg60=6.30\n",
            ],
          }),
        ),
      ),
  );

  it.effect("reports low memory when memory.high is exceeded even if memory.max is unlimited", () =>
    Effect.gen(function* () {
      expect((yield* (yield* HostResources.HostResources).readPressure).memory).toBe("severe");
    }).pipe(
      Effect.provide(
        linuxHost({
          "/proc/self/cgroup": ["0::/system.slice/t3code.service\n"],
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/pressure/io": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/meminfo": ["MemTotal: 62914560 kB\nMemAvailable: 50331648 kB\n"],
          "/sys/fs/cgroup/system.slice/t3code.service/memory.pressure": [
            "some avg10=14.00 avg60=6.40\nfull avg10=11.70 avg60=6.30\n",
          ],
          "/sys/fs/cgroup/system.slice/t3code.service/memory.max": ["max\n"],
          "/sys/fs/cgroup/system.slice/t3code.service/memory.high": [`${4 * GiB}\n`],
          "/sys/fs/cgroup/system.slice/t3code.service/memory.current": [`${4300 * MiB}\n`],
          "/sys/fs/cgroup/system.slice/t3code.service/memory.stat": [`inactive_file 0\n`],
        }),
      ),
    ),
  );

  it.effect("reports low memory when memory.max is 0", () =>
    Effect.gen(function* () {
      expect((yield* (yield* HostResources.HostResources).readPressure).memory).toBe("severe");
    }).pipe(
      Effect.provide(
        linuxHost({
          "/proc/self/cgroup": ["0::/system.slice/t3code.service\n"],
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/pressure/io": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/meminfo": ["MemTotal: 62914560 kB\nMemAvailable: 50331648 kB\n"],
          "/sys/fs/cgroup/system.slice/t3code.service/memory.pressure": [
            "some avg10=14.00 avg60=6.40\nfull avg10=11.70 avg60=6.30\n",
          ],
          "/sys/fs/cgroup/system.slice/t3code.service/memory.max": ["0\n"],
        }),
      ),
    ),
  );

  it.effect(
    "clears severe memory pressure once host RAM recovers even while PSI avg10 decays",
    () =>
      Effect.gen(function* () {
        const hostResources = yield* HostResources.HostResources;
        const samples = yield* Stream.take(hostResources.pressure, 2).pipe(
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* TestClock.adjust(HostResources.HOST_SAMPLE_INTERVAL);
        const [first, second] = yield* Fiber.join(samples);
        expect(first?.memory).toBe("severe");
        expect(second?.memory).toBe("none");
      }).pipe(
        Effect.provide(
          linuxHost({
            "/proc/self/cgroup": ["0::/system.slice/t3code.service\n"],
            "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
            "/proc/pressure/io": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
            "/proc/meminfo": [
              "MemTotal: 62914560 kB\nMemAvailable: 3145728 kB\n",
              "MemTotal: 62914560 kB\nMemAvailable: 37748736 kB\n",
            ],
            "/sys/fs/cgroup/system.slice/t3code.service/memory.pressure": [
              "some avg10=14.00 avg60=6.40\nfull avg10=11.70 avg60=6.30\n",
              "some avg10=8.00 avg60=6.40\nfull avg10=6.00 avg60=6.30\n",
            ],
            "/sys/fs/cgroup/system.slice/t3code.service/memory.max": ["max\n"],
          }),
        ),
      ),
  );

  // systemd's hybrid layout mounts cgroup v2, and so the slice's PSI, beside the v1 controllers.
  it.effect("grades the agents' memory pressure, not the host's, on a hybrid cgroup host", () =>
    Effect.gen(function* () {
      expect((yield* readPressure).memory).toBe("none");
    }).pipe(
      Effect.provide(
        linuxHost({
          "/proc/self/mountinfo": [
            [
              "30 29 0:26 / /sys/fs/cgroup/memory rw,relatime - cgroup cgroup rw,memory",
              "31 29 0:27 / /sys/fs/cgroup/unified rw,relatime - cgroup2 cgroup2 rw,nsdelegate",
            ].join("\n"),
          ],
          "/proc/meminfo": ["MemTotal: 130000000 kB\nMemAvailable: 88000000 kB\n"],
          "/proc/pressure/memory": ["some avg10=42.13 avg60=30.03\nfull avg10=5.69 avg60=5.97\n"],
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/sys/fs/cgroup/unified/agents/memory.pressure": ["some avg10=0.00\nfull avg10=0.00\n"],
        }).pipe(
          Layer.provide(
            Layer.succeed(AgentScope.AgentScope, {
              ...AgentScope.AgentScope.defaultValue(),
              controlGroups: Effect.succeed({ slice: "/agents", scopes: [] }),
            }),
          ),
        ),
      ),
    ),
  );

  it.effect("reports a nearly full disk with its free space", () =>
    Effect.gen(function* () {
      setup();
      host.disk = { bavail: 3 * 1024 * 1024 * 2, blocks: 1024 * 1024 * 1024, bsize: 512 };
      const pressure = yield* (yield* HostResources.HostResources).readPressure;
      expect(pressure).toMatchObject({ disk: "severe", diskFreeBytes: 3 * GiB });
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
        }),
      ),
    ),
  );

  it.effect("warns about a small volume that is nearly full beside a large roomy one", () =>
    Effect.gen(function* () {
      setup();
      // 1 GiB of 10 GiB is only elevated; 2 GiB of 1 TiB is severe.
      host.disk = { bavail: 2 * 1024 * 1024, blocks: 20 * 1024 * 1024, bsize: 512 };
      host.worktreesDisk = { bavail: 4 * 1024 * 1024, blocks: 2048 * 1024 * 1024, bsize: 512 };
      const pressure = yield* (yield* HostResources.HostResources).readPressure;
      expect(pressure).toMatchObject({ disk: "severe", diskFreeBytes: 2 * GiB });
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
        }),
      ),
    ),
  );

  it.effect("keeps one statfs in flight per directory while a mount hangs", () =>
    Effect.gen(function* () {
      setup();
      host.hangStatfs = true;
      const hostResources = yield* HostResources.HostResources;
      for (let sample = 0; sample < 3; sample++) {
        const fiber = yield* Effect.forkChild(hostResources.readPressure);
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(fiber);
      }
      yield* TestClock.adjust("30 seconds");
      const volumes = yield* hostResources.readDiskVolumes.pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      expect((yield* Fiber.join(volumes)).map(({ reading }) => reading.status)).toEqual([
        "busy",
        "busy",
        "timed-out",
      ]);
      // Including root now starts one extra probe, while the original probes remain in flight.
      expect(host.statfsCalls).toBe(3);
    }).pipe(
      Effect.ensuring(Effect.sync(setup)),
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
        }),
      ),
    ),
  );

  it.effect("shares disk probes between Linux pressure and the Factory host observation", () =>
    Effect.gen(function* () {
      setup();
      const resources = yield* HostResources.HostResources;
      yield* resources.readPressure;
      expect(host.statfsCalls).toBe(2);
      const observation = yield* resources.observe.pipe(Effect.forkChild);
      yield* TestClock.adjust("200 millis");
      expect((yield* Fiber.join(observation)).resources.diskFreeBytes).toBe(256 * GiB);
      const volumes = yield* resources.readDiskVolumes;
      expect(volumes).toHaveLength(3);
      expect(volumes.every(({ sampledAt, lastReadAt }) => sampledAt === lastReadAt)).toBe(true);
      expect(host.statfsCalls).toBe(3);
    }).pipe(Effect.provide(linuxHost(unlimitedCgroup))),
  );

  it.effect("uses a readable native volume when another native volume is unknown", () =>
    Effect.gen(function* () {
      setup();
      const observation = yield* (yield* HostResources.HostResources).observe.pipe(
        Effect.forkChild,
      );
      yield* TestClock.adjust("200 millis");
      const snapshot = yield* Fiber.join(observation);
      expect(snapshot.resources).toMatchObject({
        diskFreeBytes: 3 * GiB,
        diskTotalBytes: 100 * GiB,
      });
      expect(snapshot.linux).toMatchObject({ rootInodesFree: 42 });
      const volumes = yield* (yield* HostResources.HostResources).readDiskVolumes;
      expect(volumes).toMatchObject([
        { reading: { status: "ok", inodesFree: 42 } },
        { reading: { status: "timed-out" }, lastReadAt: null, level: null },
        { path: "/", reading: { status: "ok", inodesFree: 42 }, level: null },
      ]);
      expect(host.statfsCalls).toBe(0);
    }).pipe(
      Effect.provide(
        linuxHost(unlimitedCgroup, undefined, {
          readDiskSpace: (directory: string) =>
            Effect.succeed(
              directory.endsWith("/worktrees")
                ? { status: "timed-out" }
                : { status: "ok", free: 3 * GiB, total: 100 * GiB, inodesFree: 42 },
            ),
        }),
      ),
    ),
  );

  it.effect("keeps agent-slice memory pressure while host memory PSI is unreadable", () =>
    Effect.gen(function* () {
      setup();
      const hostResources = yield* HostResources.HostResources;
      let pressure = yield* hostResources.readPressure;
      for (let sample = 0; sample < 7; sample++) pressure = yield* hostResources.readPressure;
      expect(pressure.memory).toBe("severe");
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/memory": [""],
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/sys/fs/cgroup/agents/memory.pressure": ["some avg10=90.00\nfull avg10=85.00\n"],
        }),
      ),
    ),
  );

  it.effect("reads I/O pressure from the container's own cgroup, not the host's", () =>
    Effect.gen(function* () {
      setup();
      const pressure = yield* (yield* HostResources.HostResources).readPressure;
      expect(pressure.io).toBe("none");
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/pressure/io": ["some avg10=60.00 avg60=55.00\nfull avg10=60.00 avg60=55.00\n"],
          "/sys/fs/cgroup/io.pressure": [
            "some avg10=5.00 avg60=4.50\nfull avg10=4.00 avg60=4.50\n",
          ],
        }),
      ),
    ),
  );
});

const answersOnce = (level: number) => {
  let answered = false;
  return Effect.sync(() => {
    if (answered) return null;
    answered = true;
    return level;
  });
};

const layerDarwin = ({
  memoryPressureLevel,
  availableMemoryBytes,
  ...monitor
}: Partial<NativeTelemetryClient.NativeTelemetryClient["Service"]> & {
  readonly memoryPressureLevel: Effect.Effect<number | null>;
  readonly availableMemoryBytes?: number;
}) =>
  HostResources.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NativeTelemetryClient.layerTest({
          readHostResources: () =>
            memoryPressureLevel.pipe(
              Effect.map((level) => ({
                type: "memoryPressure" as const,
                version: RESOURCE_MONITOR_PROTOCOL_VERSION,
                requestId: "test",
                level,
                ...(availableMemoryBytes === undefined ? {} : { availableMemoryBytes }),
              })),
            ),
          ...monitor,
        }),
        Layer.succeed(HostProcess.Platform, "darwin"),
        FileSystem.layerNoop({}),
        layerConfig,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, {
          ...ChildProcessSpawner.make(() => Effect.die("unexpected process")),
          string: (command) => {
            if (command._tag === "StandardCommand" && command.command === "/sbin/mount") {
              return Effect.succeed("");
            }
            expect(availableMemoryBytes).toBeUndefined();
            expect(command).toMatchObject({ command: "/usr/bin/vm_stat" });
            return Effect.succeed("");
          },
        }),
      ),
    ),
  );

describe("HostResources pressure on macOS", () => {
  it.effect("keeps critical pressure visible but only warns above 8 GiB across the app", () => {
    let bytes = 2 * GiB;
    return Effect.gen(function* () {
      setup();
      const hostResources = yield* HostResources.HostResources;
      const samples = yield* Stream.take(hostResources.pressure, 2).pipe(
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* TestClock.adjust("31 seconds");
      const pressures = yield* Fiber.join(samples);
      expect(pressures.map((p) => p.memory)).toEqual(["severe", "severe"]);
      expect(pressures.map(hostPressureWarningKinds)).toEqual([[], ["memory"]]);
    }).pipe(
      Effect.provide(
        layerDarwin({
          memoryPressureLevel: Effect.succeed(4),
          processFootprints: Effect.sync(() => [
            { pid: 1, ppid: 0, name: "desktop", footprintBytes: bytes++ },
            { pid: 2, ppid: 1, name: "agent", footprintBytes: 6 * GiB },
          ]),
        }),
      ),
    );
  });

  it.effect("reads the level from the running sidecar instead of spawning sysctl", () =>
    Effect.gen(function* () {
      setup();
      const hostResources = yield* HostResources.HostResources;
      const later = yield* Stream.take(hostResources.pressure, 2).pipe(
        Stream.runCollect,
        Effect.forkScoped,
      );
      // The sidecar stops answering: two unread observations expire the warning.
      yield* TestClock.adjust("61 seconds");
      expect((yield* Fiber.join(later)).map((pressure) => pressure.memory)).toEqual([
        "severe",
        "none",
      ]);
    }).pipe(Effect.provide(layerDarwin({ memoryPressureLevel: answersOnce(4) }))),
  );

  it.effect("reads a high load average as overload only while the CPUs are busy", () =>
    Effect.gen(function* () {
      setup(0.15);
      host.load = 32;
      const hostResources = yield* HostResources.HostResources;
      const start = yield* Effect.forkChild(hostResources.readPressure);
      yield* TestClock.adjust("200 millis");
      expect((yield* Fiber.join(start)).cpu).toBe("none");
      const reads = host.reads;
      expect((yield* hostResources.readPressure).cpu).toBe("none");
      const resources = yield* hostResources.read;
      expect(resources.cpuUtilization).toBeCloseTo(0.15);
      expect(resources.availableMemoryBytes).toBe(2 * GiB);
      expect(host.reads).toBe(reads);
      host.busy = 0.98;
      yield* TestClock.adjust("31 seconds");
      const next = yield* Effect.forkChild(hostResources.readPressure);
      yield* TestClock.adjust("200 millis");
      expect((yield* Fiber.join(next)).cpu).toBe("severe");
    }).pipe(
      Effect.provide(
        layerDarwin({ memoryPressureLevel: Effect.succeed(1), availableMemoryBytes: 2 * GiB }),
      ),
    ),
  );
});
