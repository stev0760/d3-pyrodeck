import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { spawn, type ChildProcess } from "node:child_process";
import {
  AUTOEXEC_FILE,
  ProcessManager,
  ProcessStillRunningError,
  buildLaunchArgs,
  survivableCommand,
  type LaunchConfig,
} from "./ProcessManager.js";
import { readProcessFacts } from "./runRecord.js";
import { sanitizeStoredLaunchOptions } from "./launchOptions.js";
import { AUTOEXEC_BLOCK_BEGIN, AUTOEXEC_BLOCK_END } from "./autoexecBlock.js";
import { ServerEvents, serverEvents, type ServerEventMap } from "../events/ServerEvents.js";

// spawn is the real one unless a test hands ProcessManager a stand-in child (ProcessManager stop and relaunch).
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

// A queued state write may still land while the temp directory is being removed (ENOTEMPTY): retry.
const RM_TEMP = { recursive: true, force: true, maxRetries: 10, retryDelay: 20 } as const;

describe("buildLaunchArgs", () => {
  let dir: string;
  const config = (gamePath: string) => ({
    executablePath: "unused",
    gamePath,
    configFile: "server.cfg",
    telnetPort: 2092,
    telnetPassword: "x",
  });

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "pyrodeck-args-"));
  });

  afterEach(async () => {
    await fs.rm(dir, RM_TEMP);
  });

  it("passes no -autoexec when the game directory has no Startup Commands file", async () => {
    expect(await buildLaunchArgs(config(dir))).toEqual({
      args: ["-dedicated", "./server.cfg"],
      warning: null,
    });
  });

  it("passes the Startup Commands file by absolute path when it exists", async () => {
    const gameDir = path.join(dir, "Descent 3"); // a space, as in a Windows install path
    await fs.mkdir(gameDir);
    await fs.writeFile(path.join(gameDir, AUTOEXEC_FILE), "$killmsgfilter simple\n");
    const { args, warning } = await buildLaunchArgs(config(gameDir));
    expect(args).toEqual(["-dedicated", "./server.cfg", "-autoexec", path.join(gameDir, AUTOEXEC_FILE)]);
    expect(path.isAbsolute(args[3])).toBe(true);
    expect(warning).toBeNull();
  });

  it("does not pass a path the engine would truncate, and says so", async () => {
    const gameDir = path.join(dir, "x".repeat(100));
    await fs.mkdir(gameDir);
    await fs.writeFile(path.join(gameDir, AUTOEXEC_FILE), "$killmsgfilter simple\n");
    const { args, warning } = await buildLaunchArgs(config(gameDir));
    expect(args).toEqual(["-dedicated", "./server.cfg"]);
    expect(warning).toMatch(/Startup Commands not applied/);
  });

  it.each([
    [{ bindIp: "192.168.0.103" }, ["-useip", "192.168.0.103"]],
    [{ gamePort: 2116 }, ["-useport", "2116"]],
    [{ frameCap: 30 }, ["-framecap", "30"]],
    [{ noMultiBmp: true }, ["-nomultibmp"]],
    [{ gameSpyPort: 20206 }, ["-gamespyport", "20206"]],
    [{ gameSpyFile: "pro-gamespy.cfg" }, ["-gspyfile", "pro-gamespy.cfg"]],
  ])("passes the launch option %o right after the config file", async (launchOptions, flags) => {
    const { args } = await buildLaunchArgs({ ...config(dir), launchOptions });
    expect(args).toEqual(["-dedicated", "./server.cfg", ...flags]);
  });

  it("passes no launch flags when the profile sets none", async () => {
    expect((await buildLaunchArgs({ ...config(dir), launchOptions: null })).args).toEqual(["-dedicated", "./server.cfg"]);
    expect((await buildLaunchArgs({ ...config(dir), launchOptions: {} })).args).toEqual(["-dedicated", "./server.cfg"]);
  });

  it("passes no flag for a stored option that no longer validates", async () => {
    for (const stored of [{ gamePort: 0 }, { frameCap: 0 }, { bindIp: "example.org" }, { gameSpyFile: "../x" }]) {
      const launchOptions = sanitizeStoredLaunchOptions(stored);
      expect((await buildLaunchArgs({ ...config(dir), launchOptions })).args).toEqual(["-dedicated", "./server.cfg"]);
    }
  });

  it("puts launch options before additional args and -autoexec", async () => {
    await fs.writeFile(path.join(dir, AUTOEXEC_FILE), "$killmsgfilter simple\n");
    const { args } = await buildLaunchArgs({
      ...config(dir),
      launchOptions: { gamePort: 2116, gameSpyPort: 20206 },
      additionalArgs: ["-useport", "9999"],
    });
    // FindArg takes the first match, so the profile's -useport wins.
    expect(args).toEqual([
      "-dedicated", "./server.cfg",
      "-useport", "2116", "-gamespyport", "20206",
      "-useport", "9999",
      "-autoexec", path.join(dir, AUTOEXEC_FILE),
    ]);
  });
});

// A stand-in for the D3 binary: ignores its arguments and prints a line every
// 50ms until killed. POSIX shell only; the launcher logic under test is the
// same on every platform.
const FAKE_SERVER = "#!/bin/sh\nwhile true; do echo tick; sleep 0.05; done\n";
const UNUSED_PORT = 1; // nothing listens; the telnet probe just keeps failing

describe.skipIf(process.platform === "win32")("ProcessManager log health", () => {
  let dir: string;
  let exe: string;
  let pm: ProcessManager;
  const warnings: string[] = [];

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "pyrodeck-pm-"));
    exe = path.join(dir, "fake-d3");
    await fs.writeFile(exe, FAKE_SERVER, { mode: 0o755 });
    warnings.length = 0;
    pm = new ProcessManager({ logCheckDelayMs: 150, logRecheckMs: 100 });
    pm.on("logWarning", (m: string) => warnings.push(m));
  });

  afterEach(async () => {
    await pm.stop();
    await fs.rm(dir, RM_TEMP);
  });

  const launch = (logPath?: string) =>
    pm.start({
      executablePath: exe,
      gamePath: dir,
      configFile: "server.cfg",
      logPath,
      telnetPort: UNUSED_PORT,
      telnetPassword: "x",
    });

  it("marks a healthy log ok once it holds output", async () => {
    const logPath = path.join(dir, "ok.log");
    await launch(logPath);
    expect(pm.getStatus().log.state).toBe("pending");
    await expect.poll(() => pm.getStatus().log.state, { timeout: 3000 }).toBe("ok");
    expect(pm.getStatus().log.path).toBe(logPath);
    expect(await fs.readFile(logPath, "utf-8")).toContain("tick");
    expect(warnings).toEqual([]);
  });

  it("fails loudly and persistently when the log directory does not exist", async () => {
    await launch(path.join(dir, "missing-dir", "x.log"));
    await expect.poll(() => pm.getStatus().log.state, { timeout: 3000 }).toBe("failed");
    expect(pm.getStatus().log.message).toMatch(/NOT being saved/);
    expect(warnings).toHaveLength(1);
  });

  it("reports a log deleted while the server runs", async () => {
    const logPath = path.join(dir, "gone.log");
    await launch(logPath);
    await expect.poll(() => pm.getStatus().log.state, { timeout: 3000 }).toBe("ok");
    await fs.unlink(logPath);
    await expect.poll(() => pm.getStatus().log.state, { timeout: 3000 }).toBe("failed");
    expect(pm.getStatus().log.message).toMatch(/deleted or moved/);
    expect(warnings).toHaveLength(1);
  });

  it("records the -autoexec argument in the log header when Startup Commands exist", async () => {
    await fs.writeFile(path.join(dir, AUTOEXEC_FILE), "$killmsgfilter simple\n");
    const logPath = path.join(dir, "args.log");
    await launch(logPath);
    await expect
      .poll(() => fs.readFile(logPath, "utf-8"), { timeout: 3000 })
      .toContain(`Args: -dedicated ./server.cfg -autoexec ${path.join(dir, AUTOEXEC_FILE)}\n`);
  });

  it("writes the profile's block into a new Startup Commands file and passes it", async () => {
    const logPath = path.join(dir, "block.log");
    await pm.start({
      executablePath: exe,
      gamePath: dir,
      configFile: "server.cfg",
      logPath,
      telnetPort: UNUSED_PORT,
      telnetPassword: "x",
      autoexecBlock: ["$allowteamchange on", "$setteamname 0 Crimson"],
    });
    expect(await fs.readFile(path.join(dir, AUTOEXEC_FILE), "utf-8")).toBe(
      [AUTOEXEC_BLOCK_BEGIN, "$allowteamchange on", "$setteamname 0 Crimson", AUTOEXEC_BLOCK_END, ""].join("\n"),
    );
    await expect
      .poll(() => fs.readFile(logPath, "utf-8"), { timeout: 3000 })
      .toContain(`-autoexec ${path.join(dir, AUTOEXEC_FILE)}\n`);
  });

  it("reports the launch options in server.started's args, with the start reason", async () => {
    const seen: ServerEventMap["server.started"][] = [];
    const listener = (e: ServerEventMap["server.started"]) => seen.push(e);
    serverEvents.onEvent("server.started", listener);
    try {
      await pm.start(
        {
          executablePath: exe,
          gamePath: dir,
          configFile: "server.cfg",
          telnetPort: UNUSED_PORT,
          telnetPassword: "x",
          profileId: "p1",
          launchOptions: { gamePort: 2116 },
        },
        "playlist",
      );
      expect(seen).toEqual([
        {
          profileId: "p1",
          pid: pm.getStatus().pid,
          args: ["-dedicated", "./server.cfg", "-useport", "2116"],
          reason: "playlist",
        },
      ]);
    } finally {
      serverEvents.offEvent("server.started", listener);
    }
  });

  it("reports no log at all as state none", async () => {
    await launch(undefined);
    expect(pm.getStatus().log).toEqual({ path: null, state: "none", message: null });
  });
});

describe.skipIf(process.platform === "win32")("ProcessManager server events", () => {
  let dir: string;
  let exe: string;
  let pm: ProcessManager;
  let events: ServerEvents;
  let seen: string[];

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "pyrodeck-pm-ev-"));
    exe = path.join(dir, "fake-d3");
    await fs.writeFile(exe, FAKE_SERVER, { mode: 0o755 });
    events = new ServerEvents();
    seen = [];
    events.onEvent("server.started", (p) => seen.push(`started ${p.profileId} ${p.reason} ${p.args.join(" ")}`));
    events.onEvent("server.stopped", (p) => seen.push(`stopped ${p.reason}${p.via ? ` via ${p.via}` : ""}`));
    events.onEvent("server.crashed", (p) => seen.push(`crashed ${p.signal}`));
    pm = new ProcessManager({ events });
  });

  afterEach(async () => {
    await pm.stop();
    await fs.rm(dir, RM_TEMP);
  });

  const launch = (reason?: Parameters<ProcessManager["start"]>[1]) =>
    pm.start(
      {
        executablePath: exe,
        gamePath: dir,
        configFile: "server.cfg",
        telnetPort: UNUSED_PORT,
        telnetPassword: "x",
        profileId: "p1",
      },
      reason,
    );

  it("reports a start and a requested stop with their reasons", async () => {
    await launch("schedule");
    await pm.stop("schedule");
    expect(pm.getStatus().state).toBe("stopped");
    expect(seen).toEqual(["started p1 schedule -dedicated ./server.cfg", "stopped schedule"]);
  });

  it("reports a kill from outside as a crash", async () => {
    await launch();
    process.kill(pm.getStatus().pid!, "SIGKILL");
    await expect.poll(() => pm.getStatus().state, { timeout: 3000 }).toBe("crashed");
    expect(seen).toEqual(["started p1 manual -dedicated ./server.cfg", "crashed SIGKILL"]);
  });

  it("reports an exit right after a console quit as a stop, not a crash", async () => {
    await launch();
    pm.noteConsoleQuit();
    process.kill(pm.getStatus().pid!, "SIGTERM");
    await expect.poll(() => pm.getStatus().state, { timeout: 3000 }).toBe("stopped");
    expect(seen[1]).toBe("stopped manual via console");
  });

  it("emits nothing for the kill after a hang (the supervisor reported it)", async () => {
    await launch("relaunch");
    await pm.stop("hang", { kill: true });
    expect(pm.getStatus().state).toBe("stopped");
    expect(pm.getStatus().exitSignal).toBe("SIGKILL");
    expect(seen).toEqual(["started p1 relaunch -dedicated ./server.cfg"]);
  });
});

describe.skipIf(process.platform === "win32")("ProcessManager game environment", () => {
  let dir: string;
  let pm: ProcessManager;
  const saved: Record<string, string | undefined> = {};
  const SET = {
    PYRODECK_ADMIN_PASSWORD: "hunter2",
    PYRODECK_SESSION_SECRET: "s3cret",
    PYRODECK_AUTOSTART_PROFILE: "Public CTF",
    DATABASE_URL: "postgres://u:p@db/x",
    LC_TIME: "de_DE.UTF-8",
  };

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "pyrodeck-pm-env-"));
    for (const [k, v] of Object.entries(SET)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    pm = new ProcessManager({ events: new ServerEvents() });
  });

  afterEach(async () => {
    await pm.stop();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(dir, RM_TEMP);
  });

  it("starts the game without Pyrodeck's secrets and with what it needs", async () => {
    // A stand-in game that writes the environment it was given, then waits.
    const exe = path.join(dir, "fake-d3");
    const dump = path.join(dir, "env.txt");
    await fs.writeFile(exe, `#!/bin/sh\nenv > "${dump}.tmp" && mv "${dump}.tmp" "${dump}"\nwhile true; do sleep 0.05; done\n`, {
      mode: 0o755,
    });
    await pm.start({ executablePath: exe, gamePath: dir, configFile: "server.cfg", telnetPort: UNUSED_PORT, telnetPassword: "x" });
    await expect.poll(() => fs.access(dump).then(() => true, () => false), { timeout: 3000 }).toBe(true);
    const env = Object.fromEntries(
      (await fs.readFile(dump, "utf-8"))
        .split("\n")
        .filter((l) => l.includes("="))
        .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
    );
    expect(Object.keys(env).filter((k) => k.startsWith("PYRODECK_"))).toEqual([]);
    expect(env).not.toHaveProperty("DATABASE_URL");
    expect(env.PATH).toBe(process.env.PATH);
    expect(env.HOME).toBe(process.env.HOME);
    expect(env.LC_TIME).toBe("de_DE.UTF-8");
    expect(env.SDL_VIDEODRIVER).toBe(process.env.SDL_VIDEODRIVER ?? "dummy");
  });
});

describe.skipIf(process.platform === "win32")("ProcessManager re-attach", () => {
  let dir: string;
  let exe: string;
  let pm: ProcessManager;
  let events: ServerEvents;
  let seen: string[];
  let outside: ChildProcess | null;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "pyrodeck-pm-adopt-"));
    exe = path.join(dir, "fake-d3");
    await fs.writeFile(exe, FAKE_SERVER, { mode: 0o755 });
    events = new ServerEvents();
    seen = [];
    events.onEvent("server.adopted", (p) => seen.push(`adopted ${p.profileId} ${p.pid}`));
    events.onEvent("server.stopped", (p) => seen.push(`stopped ${p.reason}`));
    events.onEvent("server.crashed", (p) => seen.push(`crashed ${p.code} ${p.signal}`));
    pm = new ProcessManager({ events });
    outside = null;
  });

  afterEach(async () => {
    await pm.stop();
    if (outside?.pid) {
      try {
        process.kill(outside.pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
    await fs.rm(dir, RM_TEMP);
  });

  /** A server some earlier Pyrodeck started: not this ProcessManager's child. */
  const adoptOutsideServer = (extra: Partial<LaunchConfig> = {}) => {
    outside = spawn(exe, [], { stdio: "ignore", detached: true });
    const pid = outside.pid!;
    pm.adopt({
      pid,
      startedAt: new Date(Date.now() - 60_000),
      args: ["-dedicated", "./server.cfg"],
      config: {
        executablePath: exe,
        gamePath: dir,
        configFile: "server.cfg",
        telnetPort: UNUSED_PORT,
        telnetPassword: "x",
        profileId: "p1",
        ...extra,
      },
      isAlive: async () => (await readProcessFacts(pid)).alive,
    });
    return pid;
  };

  it("shows a re-attached server as running and stops it on request", async () => {
    const pid = adoptOutsideServer();
    expect(pm.getStatus()).toMatchObject({ state: "running", pid, adopted: true, activeProfileId: "p1" });
    expect(pm.isRunning()).toBe(true);
    await pm.stop("manual");
    expect(pm.getStatus()).toMatchObject({ state: "stopped", pid: null, stopReason: "manual" });
    expect((await readProcessFacts(pid)).alive).toBe(false);
    expect(seen).toEqual([`adopted p1 ${pid}`, "stopped manual"]);
  });

  it("notices a re-attached server that dies, as a crash", async () => {
    const pid = adoptOutsideServer();
    process.kill(pid, "SIGKILL");
    await expect.poll(() => pm.getStatus().state, { timeout: 4000 }).toBe("crashed");
    expect(seen).toEqual([`adopted p1 ${pid}`, "crashed null null"]);
  });

  it("asks the console to log in once re-attached", async () => {
    const ready = new Promise<number>((resolve) => pm.once("telnetReady", resolve));
    adoptOutsideServer();
    expect(await ready).toBe(UNUSED_PORT);
  });

  it("logs in to an AllowRemoteConsole=0 console on 127.0.0.1, whatever -useip says", async () => {
    const ready = new Promise<string>((resolve) => pm.once("telnetReady", (_port: number, host: string) => resolve(host)));
    adoptOutsideServer({ launchOptions: { bindIp: "203.0.113.7" }, allowRemoteConsole: false });
    expect(pm.consoleHost()).toBe("127.0.0.1");
    expect(await ready).toBe("127.0.0.1");
  });

  it("logs in to an AllowRemoteConsole=1 console at its -useip address (also when the setting is unrecorded)", async () => {
    adoptOutsideServer({ launchOptions: { bindIp: "203.0.113.7" }, allowRemoteConsole: true });
    expect(pm.consoleHost()).toBe("203.0.113.7");
    await pm.stop();
    adoptOutsideServer({ launchOptions: { bindIp: "203.0.113.7" } });
    expect(pm.consoleHost()).toBe("203.0.113.7");
  });
});

describe.skipIf(process.platform === "win32")("ProcessManager launch survives Pyrodeck", () => {
  it("keeps the server alive when nothing reads its output any more", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pyrodeck-pm-pipe-"));
    const exe = path.join(dir, "fake-d3");
    await fs.writeFile(exe, FAKE_SERVER, { mode: 0o755 });
    const pm = new ProcessManager({ events: new ServerEvents() });
    try {
      await pm.start({ executablePath: exe, gamePath: dir, configFile: "s.cfg", telnetPort: UNUSED_PORT, telnetPassword: "x" });
      const pid = pm.getStatus().pid!;
      // What Pyrodeck exiting does to the server: the read ends of its pipes close.
      const child = (pm as unknown as { child: ChildProcess }).child;
      child.stdout?.destroy();
      child.stderr?.destroy();
      // The fake server writes every 50 ms; without SIGPIPE ignored it dies on the first one.
      await new Promise((r) => setTimeout(r, 500));
      expect((await readProcessFacts(pid)).alive).toBe(true);
      expect(survivableCommand(exe, ["-dedicated"]).args.slice(2)).toEqual([exe, "-dedicated"]);
    } finally {
      await pm.stop();
      await fs.rm(dir, RM_TEMP);
    }
  });

  it("refuses to start an executable that is not there", async () => {
    const pm = new ProcessManager({ events: new ServerEvents() });
    await expect(
      pm.start({ executablePath: "/nonexistent/Descent3", gamePath: "/", configFile: "s.cfg", telnetPort: UNUSED_PORT, telnetPassword: "x" }),
    ).rejects.toThrow(/Cannot run \/nonexistent\/Descent3/);
    expect(pm.getStatus().state).toBe("stopped");
  });
});

/**
 * A stand-in child process: signals are recorded and end it only when listed in
 * `diesOn`; otherwise it exits when the test calls exit(). A child that SIGKILL
 * does not end at once is a process held in uninterruptible I/O, which dies only
 * when the I/O completes.
 */
class StandInChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  /** Each signal received, with the (fake) time it arrived. */
  readonly signals: { signal: string; at: number }[] = [];

  constructor(
    readonly pid: number,
    private readonly diesOn: string[] = [],
  ) {
    super();
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.signals.push({ signal, at: Date.now() });
    if (this.diesOn.includes(signal)) process.nextTick(() => this.exit(null, signal));
    return true;
  }

  exit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exitCode !== null || this.signalCode !== null) return;
    if (signal) this.signalCode = signal;
    else this.exitCode = code;
    this.emit("exit", code, signal);
  }
}

describe.skipIf(process.platform === "win32")("ProcessManager stop and relaunch", () => {
  let dir: string;
  let exe: string;
  let pm: ProcessManager;
  let seen: string[];
  let spawned: StandInChild[];

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "pyrodeck-pm-held-"));
    exe = path.join(dir, "fake-d3");
    await fs.writeFile(exe, FAKE_SERVER, { mode: 0o755 });
    const events = new ServerEvents();
    seen = [];
    events.onEvent("server.started", (p) => seen.push(`started ${p.pid}`));
    events.onEvent("server.stopped", (p) => seen.push(`stopped ${p.pid} ${p.reason}`));
    events.onEvent("server.crashed", (p) => seen.push(`crashed ${p.pid}`));
    pm = new ProcessManager({ events });
    spawned = [];
    // A spawn no test asked for gets a stand-in too (it shows in `spawned`), never a real process.
    vi.mocked(spawn).mockImplementation(() => {
      const unexpected = new StandInChild(9999);
      spawned.push(unexpected);
      return unexpected as unknown as ChildProcess;
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  });

  afterEach(async () => {
    for (const child of spawned) child.exit(null, "SIGKILL");
    // Drops the stand-ins (and any queued for a spawn that never came): spawn is the real one again.
    vi.mocked(spawn).mockReset();
    vi.useRealTimers();
    vi.restoreAllMocks();
    await fs.rm(dir, RM_TEMP);
  });

  const config = (): LaunchConfig => ({
    executablePath: exe,
    gamePath: dir,
    configFile: "server.cfg",
    telnetPort: UNUSED_PORT,
    telnetPassword: "x",
    profileId: "p1",
  });

  /** The next start() spawns `child`. */
  const nextSpawn = (child: StandInChild) => {
    vi.mocked(spawn).mockImplementationOnce(() => {
      spawned.push(child);
      return child as unknown as ChildProcess;
    });
  };

  /** Launch `child` and let its console come up, so a stop sends `quit` first. */
  const launch = async (child: StandInChild) => {
    nextSpawn(child);
    await pm.start(config());
    child.stdout.write("Remote administration enabled\n");
    for (let i = 0; i < 50 && pm.getStatus().state !== "running"; i++) await new Promise((r) => setImmediate(r));
    expect(pm.getStatus()).toMatchObject({ state: "running", pid: child.pid });
  };

  /** stop() with the (fake) time it settled at, from its call. */
  const timedStop = (...args: Parameters<ProcessManager["stop"]>) => {
    const from = Date.now();
    const result = { exited: null as boolean | null, afterMs: null as number | null };
    const done = pm.stop(...args).then((exited) => {
      result.exited = exited;
      result.afterMs = Date.now() - from;
    });
    return { result, done, from };
  };

  it("a server that exits on quit stops as before: no signal, settled when it exits", async () => {
    const child = new StandInChild(4101);
    await launch(child);
    pm.sendQuitFn = vi.fn(async () => {
      setTimeout(() => child.exit(0, null), 2_000);
    });

    const stop = timedStop("playlist");
    await vi.advanceTimersByTimeAsync(1_999);
    expect(stop.result.afterMs).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await stop.done;

    expect(pm.sendQuitFn).toHaveBeenCalledTimes(1);
    expect(child.signals).toEqual([]);
    expect(stop.result.afterMs).toBe(2_000);
    expect(pm.getStatus()).toMatchObject({ state: "stopped", pid: null, stopReason: "playlist", exitCode: 0 });
    expect(seen).toEqual(["started 4101", "stopped 4101 playlist"]);
    expect(stop.result.exited).toBe(true);
  });

  it("escalates on the same timeouts as before: SIGTERM after 5 s, SIGKILL 3 s later", async () => {
    const child = new StandInChild(4102, ["SIGKILL"]);
    await launch(child);
    pm.sendQuitFn = vi.fn(async () => {});

    const stop = timedStop("manual");
    await vi.advanceTimersByTimeAsync(8_000);
    await stop.done;

    expect(child.signals).toEqual([
      { signal: "SIGTERM", at: stop.from + 5_000 },
      { signal: "SIGKILL", at: stop.from + 8_000 },
    ]);
    expect(stop.result.afterMs).toBe(8_000);
    expect(pm.getStatus()).toMatchObject({ state: "stopped", exitSignal: "SIGKILL", stopReason: "manual" });
    expect(stop.result.exited).toBe(true);
  });

  it("a process that outlives SIGKILL: stop reports it, stays stopping, refuses a start, and its exit ends the stop", async () => {
    const child = new StandInChild(4103);
    await launch(child);
    pm.sendQuitFn = vi.fn(async () => {});

    const stop = timedStop("manual");
    await vi.advanceTimersByTimeAsync(10_000);
    await stop.done;

    // The same three steps as ever; the stop just does not claim the process is gone.
    expect(child.signals.map((s) => s.signal)).toEqual(["SIGTERM", "SIGKILL"]);
    expect(pm.getStatus()).toMatchObject({ state: "stopping", pid: 4103 });
    expect(pm.isRunning()).toBe(false);
    expect(seen).toEqual(["started 4103"]);

    const refused = pm.start(config());
    await expect(refused).rejects.toThrow(/PID 4103\) has not exited yet/);
    await expect(refused).rejects.toBeInstanceOf(ProcessStillRunningError);
    expect(spawned).toEqual([child]);
    expect(pm.getStatus()).toMatchObject({ state: "stopping", pid: 4103 });
    expect(stop.result).toEqual({ exited: false, afterMs: 10_000 });

    // The I/O completes; the kill lands.
    child.exit(null, "SIGKILL");
    expect(pm.getStatus()).toMatchObject({ state: "stopped", pid: null, stopReason: "manual", exitSignal: "SIGKILL" });
    expect(seen).toEqual(["started 4103", "stopped 4103 manual"]);

    const next = new StandInChild(4104);
    await launch(next);
    expect(spawned).toEqual([child, next]);
    expect(seen).toEqual(["started 4103", "stopped 4103 manual", "started 4104"]);
  });

  it("a restart spawns nothing while the old process lives, and once it exits the new one is tracked alone", async () => {
    const old = new StandInChild(4105);
    await launch(old);
    pm.sendQuitFn = vi.fn(async () => {});

    // A restart: stop, then wait for the exit before launching.
    const stop = timedStop("playlist");
    await vi.advanceTimersByTimeAsync(10_000);
    await stop.done;
    const waited = pm.waitForExit(60_000);
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(pm.start(config(), "playlist")).rejects.toThrow(/has not exited yet/);
    expect(spawned).toEqual([old]);
    expect(stop.result.exited).toBe(false);

    old.exit(null, "SIGKILL");
    expect(await waited).toBe(true);
    const next = new StandInChild(4106);
    await launch(next);

    expect(spawned).toEqual([old, next]);
    expect(pm.getStatus()).toMatchObject({ state: "running", pid: 4106 });
    // Nothing of the old process reaches the new one: no crash, no second stop.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pm.getStatus()).toMatchObject({ state: "running", pid: 4106 });
    expect(seen).toEqual(["started 4105", "stopped 4105 playlist", "started 4106"]);
  });

  it("a wait for the exit gives up at its bound while the process lives", async () => {
    const child = new StandInChild(4107);
    await launch(child);
    pm.sendQuitFn = vi.fn(async () => {});
    const stop = timedStop("playlist");
    await vi.advanceTimersByTimeAsync(10_000);
    await stop.done;

    let settled: boolean | null = null;
    void pm.waitForExit(60_000).then((exited) => (settled = exited));
    await vi.advanceTimersByTimeAsync(59_999);
    expect(settled).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(false);
    expect(pm.getStatus().state).toBe("stopping");
    // A second stop() while it is still stopping signals nothing new and says it has not exited.
    const again = timedStop("playlist");
    await vi.advanceTimersByTimeAsync(2_000);
    await again.done;
    expect(again.result.exited).toBe(false);
    expect(child.signals.map((s) => s.signal)).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("two launches at once spawn one process", async () => {
    const first = new StandInChild(4108);
    nextSpawn(first);
    nextSpawn(new StandInChild(4109));

    const results = await Promise.allSettled([pm.start(config()), pm.start(config())]);

    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(spawned).toEqual([first]);
    expect(pm.getStatus().pid).toBe(4108);
  });

  it("a re-attached process that outlives the kill: stop reports it, a start is refused until the PID poll sees it gone", async () => {
    let alive = true;
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    pm.adopt({
      pid: 4201,
      startedAt: new Date(Date.now() - 60_000),
      args: ["-dedicated", "./server.cfg"],
      config: config(),
      isAlive: async () => alive,
    });

    // No console login yet, so no quit: SIGTERM at once, SIGKILL 3 s later, given up 2 s after that.
    const stop = timedStop("manual");
    await vi.advanceTimersByTimeAsync(5_000);
    await stop.done;

    expect(kill.mock.calls).toEqual([
      [4201, "SIGTERM"],
      [4201, "SIGKILL"],
    ]);
    expect(pm.getStatus()).toMatchObject({ state: "stopping", pid: 4201, adopted: true });
    await expect(pm.start(config())).rejects.toThrow(/PID 4201\) has not exited yet/);
    expect(spawned).toEqual([]);
    expect(stop.result).toEqual({ exited: false, afterMs: 5_000 });

    alive = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pm.getStatus()).toMatchObject({ state: "stopped", pid: null, stopReason: "manual" });

    kill.mockRestore();
    const next = new StandInChild(4202);
    await launch(next);
    expect(spawned).toEqual([next]);
  });
});
