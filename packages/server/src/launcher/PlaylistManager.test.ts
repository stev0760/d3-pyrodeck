import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { PlaylistManager, savedRotationToResume, type PlaylistEntry } from "./PlaylistManager.js";
import type { MissionLevels } from "../gamefiles/Mn3Scanner.js";
import { FURY_LEVELS } from "../gamefiles/testing/missionFile.js";
import { sayToAll } from "../players/playerActions.js";

async function makeManager(): Promise<PlaylistManager> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pl-test-"));
  return new PlaylistManager(dir);
}

const sampleEntries: Omit<PlaylistEntry, "id">[] = [
  { label: "Mission A", missionName: "a.mn3" },
  { label: "Mission B", missionName: "b.mn3" },
  { label: "Mission C", missionName: "c.mn3" },
];

describe("PlaylistManager — rotation", () => {
  let mgr: PlaylistManager;

  // Fake timers keep the suite hermetic: production code schedules real
  // setTimeouts (level-end window, post-load re-anchor, countdown announces)
  // that would otherwise dangle past each test. Enable after makeManager so
  // its temp-dir I/O runs on the real clock; useRealTimers discards anything
  // still pending.
  beforeEach(async () => {
    mgr = await makeManager();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("emits rotate on 'Mission over.' (sequential, post-launch)", async () => {
    const pl = await mgr.create("p", "sequential", sampleEntries);
    await mgr.activate(pl.id);
    expect(mgr.consumeInitialSync()?.missionName).toBe("a.mn3");

    const rotated: PlaylistEntry[] = [];
    mgr.on("rotate", (e: PlaylistEntry) => rotated.push(e));

    mgr.onStdoutChunk("Mission over.  Looping back to first level in mission file.\n");

    expect(rotated).toHaveLength(1);
    expect(rotated[0].missionName).toBe("b.mn3");
    expect(mgr.getStatus().status).toBe("restarting");
  });

  it("first 'Mission over.' loads entry[0] when activated mid-game (no consumeInitialSync)", async () => {
    const pl = await mgr.create("p", "sequential", sampleEntries);
    await mgr.activate(pl.id);

    const rotated: PlaylistEntry[] = [];
    mgr.on("rotate", (e: PlaylistEntry) => rotated.push(e));

    mgr.onStdoutChunk("Mission over.  Looping back to first level in mission file.\n");

    expect(rotated).toHaveLength(1);
    expect(rotated[0].missionName).toBe("a.mn3");
  });

  it("'Ending level.' does NOT rotate (mid-mission level transition)", async () => {
    const pl = await mgr.create("p", "sequential", sampleEntries);
    await mgr.activate(pl.id);
    mgr.consumeInitialSync();

    const rotated: PlaylistEntry[] = [];
    mgr.on("rotate", (e: PlaylistEntry) => rotated.push(e));

    mgr.onStdoutChunk("Ending level.\n");
    expect(rotated).toHaveLength(0);
    expect(mgr.getStatus().status).toBe("active");
  });

  it("mid-mission transition ('Ending level.' then 'Opening level') clears pendingWinner", async () => {
    const pl = await mgr.create("p", "sequential", sampleEntries);
    await mgr.update(pl.id, {
      voting: { enabled: true, preAnnounceSeconds: 60, voteOpenSeconds: 30, optionCount: 2 },
    });
    await mgr.activate(pl.id);
    mgr.consumeInitialSync();

    const rotated: PlaylistEntry[] = [];
    mgr.on("rotate", (e: PlaylistEntry) => rotated.push(e));

    mgr.parseAndAnchorFromNetgameinfo(
      "Time Left: 1:00\nTime Limit: 5 minutes\nGoal: None\n",
    );
    expect(mgr.getStatus().status).toBe("voting");
    mgr.onStdoutChunk("*Alice says: 1\n");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mgr.getStatus().status).toBe("active");

    // Mid-mission level end: "Opening level" follows without "Mission
    // over." — clears the pending winner, no rotation.
    mgr.onStdoutChunk("Ending level.\n");
    mgr.onStdoutChunk("Opening level 'b.d3l'...\n");
    expect(rotated).toHaveLength(0);

    // Mission finally ends — the stale winner was cleared and the position put
    // back where the vote found it (a.mn3), so default advancement gives b.mn3
    mgr.onStdoutChunk("Mission over.  Looping back to first level in mission file.\n");
    expect(rotated).toHaveLength(1);
    expect(rotated[0].missionName).toBe("b.mn3");
  });

  it("mission end ('Ending level.' then 'Mission over.') keeps pendingWinner", async () => {
    const pl = await mgr.create("p", "sequential", sampleEntries);
    await mgr.update(pl.id, {
      voting: { enabled: true, preAnnounceSeconds: 60, voteOpenSeconds: 30, optionCount: 2 },
    });
    await mgr.activate(pl.id);
    mgr.consumeInitialSync();

    const rotated: PlaylistEntry[] = [];
    mgr.on("rotate", (e: PlaylistEntry) => rotated.push(e));

    mgr.parseAndAnchorFromNetgameinfo(
      "Time Left: 1:00\nTime Limit: 5 minutes\nGoal: None\n",
    );
    const opts = mgr.getStatus().voteOptions;
    mgr.onStdoutChunk("*Alice says: 1\n");
    await vi.advanceTimersByTimeAsync(30_000);

    // Real D3 prints these without trailing newlines, so debug output gets
    // concatenated onto the same line — matching must tolerate that.
    mgr.onStdoutChunk(
      "Ending level.2026-04-10 22:22:15.311 DEBUG [276084] [MultiSendLevelEnded@3587] Sending level ended!\n",
    );
    expect(rotated).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000);
    mgr.onStdoutChunk(
      "Mission over.  Looping back to first level in mission file.2026-04-10 22:22:16.312 DEBUG [276084] [CheckHogfile@1288] Checking\n",
    );

    // Vote winner is honored, not the natural next entry
    expect(rotated).toHaveLength(1);
    expect(rotated[0].id).toBe(opts[0].id);
  });

  it("player chat cannot trigger rotation or level-end handling", async () => {
    const pl = await mgr.create("p", "sequential", sampleEntries);
    await mgr.activate(pl.id);
    mgr.consumeInitialSync();

    const rotated: PlaylistEntry[] = [];
    mgr.on("rotate", (e: PlaylistEntry) => rotated.push(e));

    mgr.onStdoutChunk("*Griefer says: Mission over.  Looping back to first level in mission file.\n");
    mgr.onStdoutChunk("*Griefer says: Ending level.\n");

    expect(rotated).toHaveLength(0);
    expect(mgr.getStatus().status).toBe("active");
  });

  it("emits levelChanged and clears the timer when a new level loads", async () => {
    const pl = await mgr.create("p", "sequential", sampleEntries);
    await mgr.activate(pl.id);
    mgr.consumeInitialSync();

    mgr.parseAndAnchorFromNetgameinfo(
      "Time Left: 5:00\nTime Limit: 5 minutes\nGoal: None\n",
    );
    expect(mgr.getStatus().gameEndAt).not.toBeNull();

    const levels: Array<string | null> = [];
    const timerUpdates: Array<number | null> = [];
    mgr.on("levelChanged", (l: string | null) => levels.push(l));
    mgr.on("timerUpdate", (t: number | null) => timerUpdates.push(t));

    mgr.onStdoutChunk("Opening level 'b.d3l'...some concatenated debug output\n");

    expect(levels).toEqual(["b"]); // ".d3l" stripped
    expect(mgr.getStatus().currentLevel).toBe("b");
    expect(mgr.getCurrentLevel()).toBe("b");
    expect(mgr.getStatus().gameEndAt).toBeNull();
    expect(timerUpdates).toContain(null);
  });

  it("re-anchors a mid-mission level from cache WITHOUT re-querying $netgameinfo", async () => {
    // $netgameinfo permanently leaks a fixed-size engine buffer on dedicated
    // servers (~30-call budget), so mid-mission level changes must derive the
    // timer from the cached limit rather than polling.
    const pl = await mgr.create("p", "sequential", sampleEntries);
    const send = vi.fn(
      async (_cmd: string) => "Time Left: 5:00\nTime Limit: 5 minutes\nGoal: None\n",
    );
    mgr.sendCommandFn = send;
    await mgr.activate(pl.id); // activation → one $netgameinfo
    mgr.consumeInitialSync();
    await vi.advanceTimersByTimeAsync(1); // flush activate's anchorTimer
    const netCalls = () =>
      send.mock.calls.filter((c) => c[0] === "$netgameinfo").length;
    expect(netCalls()).toBe(1);

    mgr.onStdoutChunk("Opening level 'b.d3l'...\n");
    await vi.advanceTimersByTimeAsync(5_000); // LEVEL_LOAD_REANCHOR_DELAY_MS
    expect(netCalls()).toBe(1); // still one — re-anchored from cache
    expect(mgr.getStatus().gameEndAt).toBeGreaterThan(Date.now() + 290_000);
  });

  it("re-queries $netgameinfo once when a new mission opens after rotation", async () => {
    const pl = await mgr.create("p", "sequential", sampleEntries);
    const send = vi.fn(
      async (_cmd: string) => "Time Left: 5:00\nTime Limit: 5 minutes\nGoal: None\n",
    );
    mgr.sendCommandFn = send;
    await mgr.activate(pl.id);
    mgr.consumeInitialSync();
    await vi.advanceTimersByTimeAsync(1);
    const netCalls = () =>
      send.mock.calls.filter((c) => c[0] === "$netgameinfo").length;
    expect(netCalls()).toBe(1);

    // Mission end → rotate; the next mission's config may differ, so its first
    // level load refreshes the cache with exactly one query.
    mgr.onStdoutChunk(
      "Mission over.  Looping back to first level in mission file.\n",
    );
    mgr.onStdoutChunk("Opening level 'b.d3l'...\n");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(netCalls()).toBe(2);
  });

  it("parses the level name from real D3 'Opening level' output", () => {
    // D3 prints the .d3l filename with debug text concatenated, no newline.
    mgr.onStdoutChunk(
      "Opening level 'TheCore.d3l'...2026-04-03 18:46:16.868 DEBUG [563532] [FreeAllRooms@715]\n",
    );
    expect(mgr.getCurrentLevel()).toBe("TheCore");
  });

  it("clearCurrentLevel forgets the loaded level", () => {
    mgr.onStdoutChunk("Opening level 'TheCore.d3l'...\n");
    expect(mgr.getCurrentLevel()).toBe("TheCore");
    mgr.clearCurrentLevel();
    expect(mgr.getCurrentLevel()).toBeNull();
  });

  it("anchors the timer from an H:MM:SS Time Left", async () => {
    const pl = await mgr.create("p", "sequential", sampleEntries);
    await mgr.activate(pl.id);
    mgr.consumeInitialSync();

    const before = Date.now();
    // 1:05:00 = 3900s remaining, 90-minute limit
    mgr.parseAndAnchorFromNetgameinfo(
      "Time Left: 1:05:00\nTime Limit: 90 minutes\nGoal: None\n",
    );
    const gameEndAt = mgr.getStatus().gameEndAt;
    expect(gameEndAt).not.toBeNull();
    const secondsLeft = (gameEndAt! - before) / 1000;
    expect(secondsLeft).toBeGreaterThan(3895);
    expect(secondsLeft).toBeLessThan(3905);
  });

  it("drops 'Mission over.' while restarting, then resumes after markRotationComplete", () => {
    return (async () => {
      const pl = await mgr.create("p", "sequential", sampleEntries);
      await mgr.activate(pl.id);
      mgr.consumeInitialSync();

      const rotated: PlaylistEntry[] = [];
      mgr.on("rotate", (e: PlaylistEntry) => rotated.push(e));

      mgr.onStdoutChunk("Mission over.  Looping back to first level in mission file.\n");
      mgr.onStdoutChunk("Mission over.  Looping back to first level in mission file.\n");
      expect(rotated).toHaveLength(1);

      mgr.markRotationComplete();
      expect(mgr.getStatus().status).toBe("active");

      mgr.onStdoutChunk("Mission over.  Looping back to first level in mission file.\n");
      expect(rotated).toHaveLength(2);
      expect(rotated[1].missionName).toBe("c.mn3");
    })();
  });

  it("loops back to entry[0] after the last entry (sequential)", async () => {
    const pl = await mgr.create("p", "sequential", sampleEntries);
    await mgr.activate(pl.id);
    mgr.consumeInitialSync();

    const rotated: PlaylistEntry[] = [];
    mgr.on("rotate", (e: PlaylistEntry) => rotated.push(e));

    for (let i = 0; i < 3; i++) {
      mgr.onStdoutChunk("Mission over.  Looping back to first level in mission file.\n");
      mgr.markRotationComplete();
    }

    expect(rotated.map((e) => e.missionName)).toEqual(["b.mn3", "c.mn3", "a.mn3"]);
  });

  it("buffers partial stdout lines correctly", async () => {
    const pl = await mgr.create("p", "sequential", sampleEntries);
    await mgr.activate(pl.id);
    mgr.consumeInitialSync();

    const rotated: PlaylistEntry[] = [];
    mgr.on("rotate", (e: PlaylistEntry) => rotated.push(e));

    mgr.onStdoutChunk("Mission over.  Looping back to first ");
    expect(rotated).toHaveLength(0);
    mgr.onStdoutChunk("level in mission file.\n");
    expect(rotated).toHaveLength(1);
  });

  it("ignores 'Mission over.' when no playlist is active", () => {
    mgr.onStdoutChunk("Mission over.  Looping back to first level in mission file.\n");
    expect(mgr.getStatus().status).toBe("inactive");
  });
});

describe("PlaylistManager — pause after a failed restart", () => {
  const missionOver = "Mission over.  Looping back to first level in mission file.\n";

  it("pause stops rotation until resume; markRotationComplete does not unpause", async () => {
    const mgr = await makeManager();
    const pl = await mgr.create("p", "sequential", sampleEntries);
    await mgr.activate(pl.id);
    mgr.consumeInitialSync();
    const rotated: PlaylistEntry[] = [];
    mgr.on("rotate", (e: PlaylistEntry) => rotated.push(e));
    let statusEvents = 0;
    mgr.on("statusChanged", () => statusEvents++);

    mgr.onStdoutChunk(missionOver);
    expect(rotated.map((e) => e.missionName)).toEqual(["b.mn3"]);

    mgr.pause('Rotation to "Mission B" failed: server exited during startup');
    expect(mgr.getStatus()).toMatchObject({
      status: "paused",
      pausedReason: 'Rotation to "Mission B" failed: server exited during startup',
    });
    expect(mgr.getStatus().pausedAt).toEqual(expect.any(Number));
    expect(statusEvents).toBe(1);

    mgr.markRotationComplete();
    mgr.onStdoutChunk(missionOver);
    expect(mgr.getStatus().status).toBe("paused");
    expect(rotated).toHaveLength(1);

    expect(mgr.resume()).toBe(true);
    expect(mgr.getStatus()).toMatchObject({ status: "active", pausedReason: null, pausedAt: null });
    expect(statusEvents).toBe(2);
    mgr.onStdoutChunk(missionOver);
    expect(rotated.map((e) => e.missionName)).toEqual(["b.mn3", "c.mn3"]);
    expect(mgr.resume()).toBe(false); // not paused any more
  });

  it("keeps the pause across a Pyrodeck restart", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pl-test-"));
    const mgr = new PlaylistManager(dir);
    const pl = await mgr.create("p", "sequential", sampleEntries);
    await mgr.activate(pl.id);
    mgr.pause("restart never answered");
    await vi.waitFor(async () => {
      const raw = await fs.readFile(path.join(dir, "playlist-state.json"), "utf-8");
      expect(JSON.parse(raw).paused?.reason).toBe("restart never answered");
    });

    const again = new PlaylistManager(dir);
    await again.restoreState();
    expect(again.getStatus()).toMatchObject({
      status: "paused",
      activePlaylistId: pl.id,
      pausedReason: "restart never answered",
    });
  });

  it("activating or deactivating clears a pause; pause without a playlist is a no-op", async () => {
    const mgr = await makeManager();
    mgr.pause("nothing active");
    expect(mgr.getStatus().status).toBe("inactive");

    const pl = await mgr.create("p", "sequential", sampleEntries);
    await mgr.activate(pl.id);
    mgr.pause("x");
    await mgr.activate(pl.id);
    expect(mgr.getStatus()).toMatchObject({ status: "active", pausedReason: null });
    mgr.pause("y");
    mgr.deactivate();
    expect(mgr.getStatus()).toMatchObject({ status: "inactive", pausedReason: null });
  });
});

describe("PlaylistManager — download results", () => {
  const report = (playlistId: string) => ({
    playlistId,
    at: 1,
    summary: "2 hosted",
    results: [],
  });

  it("keeps the active playlist's report in the status and announces it", async () => {
    const mgr = await makeManager();
    const pl = await mgr.create("p", "sequential", sampleEntries);
    const other = await mgr.create("q", "sequential", sampleEntries);
    let statusEvents = 0;
    mgr.on("statusChanged", () => statusEvents++);

    mgr.setDownloads(report(pl.id)); // nothing active
    expect(mgr.getStatus().downloads).toBeNull();
    mgr.setDownloads(null); // nothing to clear
    expect(statusEvents).toBe(0);

    await mgr.activate(pl.id);
    expect(mgr.getActivePlaylist()?.id).toBe(pl.id);
    mgr.setDownloads(report(pl.id));
    expect(mgr.getStatus().downloads).toMatchObject({ playlistId: pl.id, summary: "2 hosted" });
    expect(statusEvents).toBe(1);

    mgr.setDownloads(report(other.id)); // a late report for another playlist
    expect(mgr.getStatus().downloads?.playlistId).toBe(pl.id);
    expect(statusEvents).toBe(1);
  });

  it("forgets the report on activation and deactivation", async () => {
    const mgr = await makeManager();
    const pl = await mgr.create("p", "sequential", sampleEntries);
    await mgr.activate(pl.id);
    mgr.setDownloads(report(pl.id));
    await mgr.activate(pl.id);
    expect(mgr.getStatus().downloads).toBeNull();
    mgr.setDownloads(report(pl.id));
    mgr.deactivate();
    expect(mgr.getStatus().downloads).toBeNull();
    expect(mgr.getActivePlaylist()).toBeNull();
  });
});

describe("PlaylistManager — voting", () => {
  let mgr: PlaylistManager;

  beforeEach(async () => {
    mgr = await makeManager();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("tallies vote chat lines and resolves to winner", async () => {
    const pl = await mgr.create("p", "sequential", sampleEntries);
    await mgr.update(pl.id, {
      voting: { enabled: true, preAnnounceSeconds: 60, voteOpenSeconds: 30, optionCount: 2 },
    });
    await mgr.activate(pl.id);
    mgr.consumeInitialSync();

    // Anchor a timer with a long enough window that scheduling kicks in
    mgr.parseAndAnchorFromNetgameinfo(
      "Time Left: 1:00\nTime Limit: 5 minutes\nGoal: None\n",
    );

    // Voting won't open until the preAnnounce timer fires; force-open by
    // calling parseAndAnchorFromNetgameinfo with a short time-left so
    // scheduleVoting's "already inside the window" branch triggers.
    mgr.parseAndAnchorFromNetgameinfo(
      "Time Left: 0:30\nTime Limit: 5 minutes\nGoal: None\n",
    );

    expect(mgr.getStatus().status).toBe("voting");
    const opts = mgr.getStatus().voteOptions;
    expect(opts.length).toBeGreaterThan(0);

    // Players vote
    mgr.onStdoutChunk("*Alice says: 1\n");
    mgr.onStdoutChunk("*Bob says: 2\n");
    mgr.onStdoutChunk("*Carol says: 1\n");

    const results: Array<{ winner: PlaylistEntry; counts: number[] }> = [];
    mgr.on("voteResult", (winner: PlaylistEntry, counts: number[]) => {
      results.push({ winner, counts });
    });

    // Trigger mission end — should tally immediately
    mgr.onStdoutChunk("Mission over.  Looping back to first level in mission file.\n");

    expect(results).toHaveLength(1);
    expect(results[0].counts[0]).toBe(2);
    expect(results[0].counts[1]).toBe(1);
    expect(results[0].winner.id).toBe(opts[0].id);
  });

  it("vote ties resolve to the first option", async () => {
    const pl = await mgr.create("p", "sequential", sampleEntries);
    await mgr.update(pl.id, {
      voting: { enabled: true, preAnnounceSeconds: 60, voteOpenSeconds: 30, optionCount: 2 },
    });
    await mgr.activate(pl.id);
    mgr.consumeInitialSync();

    mgr.parseAndAnchorFromNetgameinfo(
      "Time Left: 1:00\nTime Limit: 5 minutes\nGoal: None\n",
    );
    const opts = mgr.getStatus().voteOptions;

    mgr.onStdoutChunk("*Alice says: 1\n");
    mgr.onStdoutChunk("*Bob says: 2\n");

    const results: Array<{ winner: PlaylistEntry }> = [];
    mgr.on("voteResult", (winner: PlaylistEntry) => results.push({ winner }));

    mgr.onStdoutChunk("Mission over.  Looping back to first level in mission file.\n");
    expect(results).toHaveLength(1);
    expect(results[0].winner.id).toBe(opts[0].id);
  });

  it("zero votes resolve to the first option", async () => {
    const pl = await mgr.create("p", "sequential", sampleEntries);
    await mgr.update(pl.id, {
      voting: { enabled: true, preAnnounceSeconds: 60, voteOpenSeconds: 30, optionCount: 2 },
    });
    await mgr.activate(pl.id);
    mgr.consumeInitialSync();

    mgr.parseAndAnchorFromNetgameinfo(
      "Time Left: 1:00\nTime Limit: 5 minutes\nGoal: None\n",
    );
    const opts = mgr.getStatus().voteOptions;

    const results: Array<{ winner: PlaylistEntry }> = [];
    mgr.on("voteResult", (winner: PlaylistEntry) => results.push({ winner }));

    mgr.onStdoutChunk("Mission over.  Looping back to first level in mission file.\n");
    expect(results).toHaveLength(1);
    expect(results[0].winner.id).toBe(opts[0].id);
  });

  it("ignores chat numbers when not in voting state", async () => {
    const pl = await mgr.create("p", "sequential", sampleEntries);
    await mgr.activate(pl.id);

    // No timer anchored, no voting open
    mgr.onStdoutChunk("*Alice says: 1\n");

    expect(mgr.getStatus().voteOptions).toHaveLength(0);
  });

  it("vote closing via timer does NOT rotate early; rotation waits for level end", async () => {
    const pl = await mgr.create("p", "sequential", sampleEntries);
    await mgr.update(pl.id, {
      voting: { enabled: true, preAnnounceSeconds: 60, voteOpenSeconds: 30, optionCount: 2 },
    });
    await mgr.activate(pl.id);
    mgr.consumeInitialSync();

    const rotated: PlaylistEntry[] = [];
    mgr.on("rotate", (e: PlaylistEntry) => rotated.push(e));

    const results: Array<{ winner: PlaylistEntry; counts: number[] }> = [];
    mgr.on("voteResult", (winner: PlaylistEntry, counts: number[]) => {
      results.push({ winner, counts });
    });

    // preAnnounceSeconds=60 and timeLeft=60 triggers the "already inside
    // the window" branch → openVoting fires immediately.
    mgr.parseAndAnchorFromNetgameinfo(
      "Time Left: 1:00\nTime Limit: 5 minutes\nGoal: None\n",
    );
    expect(mgr.getStatus().status).toBe("voting");
    const opts = mgr.getStatus().voteOptions;
    expect(opts.length).toBeGreaterThan(0);

    // Players vote — option 1 wins
    mgr.onStdoutChunk("*Alice says: 1\n");
    mgr.onStdoutChunk("*Bob says: 1\n");
    mgr.onStdoutChunk("*Carol says: 2\n");

    // Vote window closes (voteOpenSeconds=30)
    await vi.advanceTimersByTimeAsync(30_000);

    // Winner is announced but NO rotation yet — level still has ~30s to play
    expect(results).toHaveLength(1);
    expect(results[0].counts[0]).toBe(2);
    expect(results[0].winner.id).toBe(opts[0].id);
    expect(rotated).toHaveLength(0);
    expect(mgr.getStatus().status).toBe("active");

    // Mission finally ends — now we rotate to the stored winner
    mgr.onStdoutChunk("Mission over.  Looping back to first level in mission file.\n");
    expect(rotated).toHaveLength(1);
    expect(rotated[0].id).toBe(opts[0].id);
    expect(mgr.getStatus().status).toBe("restarting");
  });

  it("drift-correction re-anchor after vote close does not re-open voting", async () => {
    const pl = await mgr.create("p", "sequential", sampleEntries);
    await mgr.update(pl.id, {
      voting: { enabled: true, preAnnounceSeconds: 60, voteOpenSeconds: 30, optionCount: 2 },
    });
    await mgr.activate(pl.id);
    mgr.consumeInitialSync();

    mgr.parseAndAnchorFromNetgameinfo(
      "Time Left: 1:00\nTime Limit: 5 minutes\nGoal: None\n",
    );
    expect(mgr.getStatus().status).toBe("voting");

    mgr.onStdoutChunk("*Alice says: 1\n");
    await vi.advanceTimersByTimeAsync(30_000);

    // Vote closed, pendingWinner is set, status is "active" again.
    expect(mgr.getStatus().status).toBe("active");

    // Simulate drift correction re-anchor with time still on the clock.
    // scheduleVoting() must NOT re-open voting while a winner is pending.
    mgr.parseAndAnchorFromNetgameinfo(
      "Time Left: 0:25\nTime Limit: 5 minutes\nGoal: None\n",
    );
    expect(mgr.getStatus().status).toBe("active");
    expect(mgr.getStatus().voteOptions).toHaveLength(0);
  });

  it("emits voteReceived on new vote and on vote change, suppresses duplicates", async () => {
    const pl = await mgr.create("p", "sequential", sampleEntries);
    await mgr.update(pl.id, {
      voting: { enabled: true, preAnnounceSeconds: 60, voteOpenSeconds: 30, optionCount: 2 },
    });
    await mgr.activate(pl.id);
    mgr.consumeInitialSync();

    mgr.parseAndAnchorFromNetgameinfo(
      "Time Left: 1:00\nTime Limit: 5 minutes\nGoal: None\n",
    );
    expect(mgr.getStatus().status).toBe("voting");

    const received: Array<{
      playerName: string;
      changed: boolean;
      voterCount: number;
      optionIndex: number;
    }> = [];
    mgr.on("voteReceived", (p: typeof received[number]) => received.push(p));

    mgr.onStdoutChunk("*Alice says: 1\n");
    mgr.onStdoutChunk("*Alice says: 1\n"); // duplicate — should be suppressed
    mgr.onStdoutChunk("*Alice says: 2\n"); // changed vote
    mgr.onStdoutChunk("*Bob says: 1\n");

    expect(received).toHaveLength(3);
    expect(received[0].playerName).toBe("Alice");
    expect(received[0].changed).toBe(false);
    expect(received[1].playerName).toBe("Alice");
    expect(received[1].changed).toBe(true);
    expect(received[1].optionIndex).toBe(1);
    expect(received[2].playerName).toBe("Bob");
    expect(received[2].voterCount).toBe(2);
  });

  it("emits voteReminder periodically while voting is open", async () => {
    const pl = await mgr.create("p", "sequential", sampleEntries);
    await mgr.update(pl.id, {
      voting: { enabled: true, preAnnounceSeconds: 60, voteOpenSeconds: 60, optionCount: 2 },
    });
    await mgr.activate(pl.id);
    mgr.consumeInitialSync();

    const reminders: PlaylistEntry[][] = [];
    mgr.on("voteReminder", (opts: PlaylistEntry[]) => reminders.push(opts));

    mgr.parseAndAnchorFromNetgameinfo(
      "Time Left: 1:00\nTime Limit: 5 minutes\nGoal: None\n",
    );
    expect(mgr.getStatus().status).toBe("voting");

    // 25s of voting → reminders should fire at 10s and 20s (two)
    await vi.advanceTimersByTimeAsync(25_000);
    expect(reminders.length).toBe(2);

    // Advance past vote close (voteOpenSeconds=60, so 60s total)
    await vi.advanceTimersByTimeAsync(40_000);
    expect(mgr.getStatus().status).toBe("active"); // vote closed
    const countAtClose = reminders.length;

    // After close, no more reminders
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reminders.length).toBe(countAtClose);
  });

  it("level ends mid-vote: tally and rotate together (no deferral)", async () => {
    const pl = await mgr.create("p", "sequential", sampleEntries);
    await mgr.update(pl.id, {
      voting: { enabled: true, preAnnounceSeconds: 60, voteOpenSeconds: 30, optionCount: 2 },
    });
    await mgr.activate(pl.id);
    mgr.consumeInitialSync();

    const rotated: PlaylistEntry[] = [];
    mgr.on("rotate", (e: PlaylistEntry) => rotated.push(e));

    mgr.parseAndAnchorFromNetgameinfo(
      "Time Left: 1:00\nTime Limit: 5 minutes\nGoal: None\n",
    );
    expect(mgr.getStatus().status).toBe("voting");

    mgr.onStdoutChunk("*Alice says: 1\n");
    // Mission ends before the vote window closes — tally + rotate together.
    mgr.onStdoutChunk("Mission over.  Looping back to first level in mission file.\n");

    expect(rotated).toHaveLength(1);
    expect(mgr.getStatus().status).toBe("restarting");
  });
});

describe("PlaylistManager — the hold before a restart", () => {
  const missionOver = "Mission over.  Looping back to first level in mission file.\n";
  let mgr: PlaylistManager;
  let sent: string[];
  let rotated: PlaylistEntry[];

  beforeEach(async () => {
    mgr = await makeManager();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** An active playlist past its initial sync, a console that records each line, `humans` on the server. */
  async function activeWith(humans: number | null, holdSeconds?: number): Promise<void> {
    const pl = await mgr.create("p", "sequential", sampleEntries);
    if (holdSeconds !== undefined) await mgr.update(pl.id, { holdSeconds });
    await mgr.activate(pl.id);
    mgr.consumeInitialSync();
    mgr.humansFn = () => humans;
    sent = [];
    mgr.sendCommandFn = async (cmd: string) => {
      sent.push(cmd);
      return "";
    };
    rotated = [];
    mgr.on("rotate", (e: PlaylistEntry) => rotated.push(e));
  }

  it("holds after the loop-back level opens, counts down, then rotates", async () => {
    await activeWith(1);
    mgr.onStdoutChunk(missionOver);
    expect(mgr.getStatus().status).toBe("holding");
    expect(mgr.getStatus().holdEntry?.missionName).toBe("b.mn3");
    expect(mgr.getStatus().holdEndsAt).toBeNull(); // waiting for the loop-back level
    expect(rotated).toHaveLength(0);

    mgr.onStdoutChunk("Opening level 'a.d3l'...\n");
    await vi.advanceTimersByTimeAsync(2_999);
    expect(sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual(["$wait on"]); // held, and waiting for a human to be back in the level
    expect(mgr.getStatus().holdEndsAt).toBeNull();

    await vi.advanceTimersByTimeAsync(20_000); // the client's score screen and level load
    mgr.onStdoutChunk("*Reaper[BOT] has joined the Anarchy\n");
    // A bot is not a player coming back; `$players` (answered with nothing here) is read meanwhile.
    expect(sent.filter((c) => c !== "$players")).toEqual(["$wait on"]);
    expect(sent.filter((c) => c === "$players").length).toBeGreaterThan(0);
    mgr.onStdoutChunk("*Bob has joined the Anarchy\n");
    expect(sent.some((c) => c.startsWith("say ") && c.includes("Mission B") && c.includes("30 seconds"))).toBe(true);
    expect(mgr.getStatus().holdEndsAt).not.toBeNull();

    await vi.advanceTimersByTimeAsync(29_999);
    expect(rotated).toHaveLength(0);
    expect(sent.filter((c) => c.includes("Restarting into Mission B"))).toHaveLength(3); // 20, 10, 5
    await vi.advanceTimersByTimeAsync(1);
    expect(rotated.map((e) => e.missionName)).toEqual(["b.mn3"]);
    expect(mgr.getStatus().status).toBe("restarting");
    expect(sent).not.toContain("$wait off"); // the server quits held
    expect(sent).not.toContain("$netgameinfo"); // no timer for the level the restart throws away
  });

  it("starts the countdown anyway when the loop-back level never opens", async () => {
    await activeWith(2);
    mgr.onStdoutChunk(missionOver);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent[0]).toBe("$wait on");
    await vi.advanceTimersByTimeAsync(45_000); // no join line either: the countdown starts at the cap
    expect(sent.some((c) => c.includes("30 seconds"))).toBe(true);
    expect(rotated).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(rotated).toHaveLength(1);
  });

  it("restarts at once when the server has emptied by the time the wait for players runs out", async () => {
    let humans = 1;
    await activeWith(1);
    mgr.humansFn = () => humans;
    mgr.onStdoutChunk(missionOver);
    mgr.onStdoutChunk("Opening level 'a.d3l'...\n");
    await vi.advanceTimersByTimeAsync(3_000);
    humans = 0;
    await vi.advanceTimersByTimeAsync(45_000);
    expect(rotated).toHaveLength(1);
    expect(sent.filter((c) => c.startsWith("say "))).toHaveLength(0);
  });

  it("repeats the opening lines, with the time left, for a player who arrives during the countdown", async () => {
    await activeWith(2);
    mgr.onStdoutChunk(missionOver);
    mgr.onStdoutChunk("Opening level 'a.d3l'...\n");
    await vi.advanceTimersByTimeAsync(3_000);
    mgr.onStdoutChunk("*Bob has joined the Anarchy\n");
    await vi.advanceTimersByTimeAsync(12_000);
    mgr.onStdoutChunk("Downloading mission data...100 Percent Complete*Ann has joined the Anarchy\n");
    expect(sent.filter((c) => c.includes("Mission over.")).map((c) => /(\d+) seconds/.exec(c)?.[1])).toEqual(["30", "18"]);
    await vi.advanceTimersByTimeAsync(14_000);
    mgr.onStdoutChunk("*Cy has joined the Anarchy\n"); // 4 s left: the countdown line is enough
    expect(sent.filter((c) => c.includes("Mission over."))).toHaveLength(2);
  });

  it("a chat line that quotes a join does not start the countdown", async () => {
    await activeWith(1);
    mgr.onStdoutChunk(missionOver);
    mgr.onStdoutChunk("Opening level 'a.d3l'...\n");
    await vi.advanceTimersByTimeAsync(3_000);
    mgr.onStdoutChunk("*Bob says: *Ann has joined the Anarchy\n");
    expect(sent).toEqual(["$wait on"]);
  });

  it("holds when who is on is not known yet", async () => {
    await activeWith(null);
    mgr.onStdoutChunk(missionOver);
    expect(mgr.getStatus().status).toBe("holding");
  });

  it("rotates at once with nobody on", async () => {
    await activeWith(0);
    mgr.onStdoutChunk(missionOver);
    expect(rotated).toHaveLength(1);
    expect(mgr.getStatus().status).toBe("restarting");
    expect(sent).toHaveLength(0);
  });

  it("rotates at once when the playlist's hold is 0", async () => {
    await activeWith(3, 0);
    mgr.onStdoutChunk(missionOver);
    expect(rotated).toHaveLength(1);
  });

  it("uses the playlist's own hold length", async () => {
    await activeWith(1, 12);
    mgr.onStdoutChunk(missionOver);
    mgr.onStdoutChunk("Opening level 'a.d3l'...\n");
    await vi.advanceTimersByTimeAsync(3_000);
    mgr.onStdoutChunk("*Bob has joined the Anarchy\n");
    expect(sent.some((c) => c.includes("12 seconds"))).toBe(true);
    expect(sent.filter((c) => c.includes("Restarting into"))).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(7_000);
    expect(sent.filter((c) => c.includes("Restarting into"))).toHaveLength(2); // 10, 5
    await vi.advanceTimersByTimeAsync(5_000);
    expect(rotated).toHaveLength(1);
  });

  it("lets the players go and does not rotate when the playlist is deactivated mid-hold", async () => {
    await activeWith(1);
    mgr.onStdoutChunk(missionOver);
    mgr.onStdoutChunk("Opening level 'a.d3l'...\n");
    await vi.advanceTimersByTimeAsync(3_000);
    mgr.deactivate();
    expect(sent).toContain("$wait off");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(rotated).toHaveLength(0);
  });

  it("cancelHold (the operator took over) lets the players go and stays active", async () => {
    await activeWith(1);
    mgr.onStdoutChunk(missionOver);
    mgr.onStdoutChunk("Opening level 'a.d3l'...\n");
    await vi.advanceTimersByTimeAsync(3_000);
    mgr.cancelHold();
    expect(sent).toContain("$wait off");
    expect(mgr.getStatus().status).toBe("active");
    expect(mgr.getStatus().holdEntry).toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(rotated).toHaveLength(0);
  });

  it("a cancel before the countdown sends no $wait off (nothing was held)", async () => {
    await activeWith(1);
    mgr.onStdoutChunk(missionOver);
    mgr.cancelHold();
    expect(sent).toHaveLength(0);
  });

  it("rotationSkipped after a hold releases the held server", async () => {
    await activeWith(1);
    mgr.onStdoutChunk(missionOver);
    mgr.onStdoutChunk("Opening level 'a.d3l'...\n");
    await vi.advanceTimersByTimeAsync(3_000);
    mgr.onStdoutChunk("*Bob has joined the Anarchy\n");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(rotated).toHaveLength(1);
    mgr.rotationSkipped();
    expect(sent).toContain("$wait off");
    expect(mgr.getStatus().status).toBe("active");
  });

  it("a healthy restart forgets the wait: a later skip sends no $wait off", async () => {
    await activeWith(1);
    mgr.onStdoutChunk(missionOver);
    mgr.onStdoutChunk("Opening level 'a.d3l'...\n");
    await vi.advanceTimersByTimeAsync(3_000);
    mgr.onStdoutChunk("*Bob has joined the Anarchy\n");
    await vi.advanceTimersByTimeAsync(30_000);
    mgr.markRotationComplete();
    mgr.rotationSkipped();
    expect(sent).not.toContain("$wait off");
  });

  it("ignores a second 'Mission over.' during the hold", async () => {
    await activeWith(1);
    mgr.onStdoutChunk(missionOver);
    mgr.onStdoutChunk(missionOver);
    mgr.onStdoutChunk("Opening level 'a.d3l'...\n");
    await vi.advanceTimersByTimeAsync(3_000);
    mgr.onStdoutChunk("*Bob has joined the Anarchy\n");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(rotated.map((e) => e.missionName)).toEqual(["b.mn3"]);
  });
});

describe("PlaylistManager — a Pyrodeck restart", () => {
  // As a re-attached server prints them on its console (Ending level. without its newline).
  const missionOver = "Ending level.Mission over.  Looping back to first level in mission file.\n";
  const fourEntries: Omit<PlaylistEntry, "id">[] = [
    { label: "Skybox", missionName: "skybox.mn3" },
    { label: "Stonecutter", missionName: "stonecutter.mn3" },
    { label: "BBQ", missionName: "bbq.mn3" },
    { label: "Bluedev", missionName: "bluedev.mn3" },
  ];
  const realSetImmediate = setImmediate;
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "pl-test-"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /**
   * Wait (real time) until the saved state says what `want` checks, or two seconds pass: the state is written in the
   * background. The test then goes on either way, so a state that never gets there fails the test's own assertions.
   */
  async function saved(want: (state: Record<string, unknown>) => boolean): Promise<void> {
    const deadline = performance.now() + 2_000;
    while (performance.now() < deadline) {
      try {
        if (want(JSON.parse(await fs.readFile(path.join(dir, "playlist-state.json"), "utf-8")))) return;
      } catch {
        // not written yet, or being replaced
      }
      await new Promise<void>((r) => realSetImmediate(r));
    }
  }

  /** The runner a restarted Pyrodeck builds for the server: the saved state, a console, the rotations it asks for. */
  async function restarted(): Promise<{ mgr: PlaylistManager; rotated: PlaylistEntry[]; sent: string[] }> {
    const mgr = new PlaylistManager(dir);
    await mgr.restoreState();
    const sent: string[] = [];
    mgr.sendCommandFn = async (cmd: string) => {
      sent.push(cmd);
      return "";
    };
    const rotated: PlaylistEntry[] = [];
    mgr.on("rotate", (e: PlaylistEntry) => rotated.push(e));
    return { mgr, rotated, sent };
  }

  /** Activated while a server runs, then three more rotations: the server runs the last entry. */
  async function playedThrough(
    mode: "sequential" | "shuffle" | "weighted",
  ): Promise<{ mgr: PlaylistManager; played: PlaylistEntry[] }> {
    const mgr = new PlaylistManager(dir);
    const pl = await mgr.create("Soak", mode, fourEntries);
    await mgr.update(pl.id, { holdSeconds: 0 });
    await mgr.activate(pl.id);
    const played: PlaylistEntry[] = [];
    mgr.on("rotate", (e: PlaylistEntry) => played.push(e));
    for (let i = 0; i < 4; i++) {
      mgr.onStdoutChunk(missionOver);
      mgr.onStdoutChunk("Opening level 'level1.d3l'...\n"); // the loop-back level, or the restarted server's first
      mgr.markRotationComplete();
    }
    return { mgr, played };
  }

  it("sequential: the next rotation goes to the entry after the one the re-attached server runs", async () => {
    const { mgr, played } = await playedThrough("sequential");
    expect(played.map((e) => e.label)).toEqual(["Skybox", "Stonecutter", "BBQ", "Bluedev"]);
    await saved((s) => s.currentIndex === mgr.getStatus().currentIndex && !s.pending);

    const after = await restarted();
    const restored = after.mgr.getStatus();
    after.mgr.onStdoutChunk(missionOver);

    expect(after.rotated.map((e) => e.label)).toEqual(["Skybox"]);
    expect(restored).toMatchObject({ status: "active", currentIndex: 3, currentEntry: { label: "Bluedev" } });
  });

  it("shuffle: the round goes on where it was, with no entry repeated or left out", async () => {
    const mgr = new PlaylistManager(dir);
    const pl = await mgr.create("Soak", "shuffle", fourEntries);
    await mgr.update(pl.id, { holdSeconds: 0 });
    await mgr.activate(pl.id);
    mgr.consumeInitialSync(); // launched into the first entry, outside the round
    // What the server runs after each entry: a restart, or (the round starting with the entry it runs) a move
    // inside the mission, done when its level opens.
    const played: string[] = [];
    const next = (m: PlaylistManager) => {
      m.onStdoutChunk(missionOver);
      m.onStdoutChunk("Opening level 'level1.d3l'...\n");
      m.markRotationComplete();
      played.push(m.getStatus().runningEntry!.label);
    };
    for (let i = 0; i < 2; i++) next(mgr);
    await saved(
      (s) =>
        s.currentIndex === mgr.getStatus().currentIndex &&
        !s.pending &&
        Array.isArray(s.shuffleOrder) &&
        s.shuffleOrder.length === 2,
    );

    const after = await restarted();
    const restored = after.mgr.getStatus();
    for (let i = 0; i < 2; i++) next(after.mgr);

    expect(new Set(played).size).toBe(4);
    expect(restored.currentEntry?.label).toBe(played[1]);
  });

  it("weighted: the saved position is the entry the server runs (the one a vote leaves out)", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.6); // weights 1:1:1:1, so the third entry every draw
    const { mgr, played } = await playedThrough("weighted");
    // BBQ drawn again while it runs: the same mission, so no restart (its level opening ends the switch).
    expect(played.map((e) => e.label)).toEqual(["Skybox", "BBQ"]);
    expect(mgr.getStatus()).toMatchObject({ status: "active", currentEntry: { label: "BBQ" } });
    await saved((s) => s.currentIndex === mgr.getStatus().currentIndex && !s.pending);

    const after = await restarted();
    expect(after.mgr.getStatus()).toMatchObject({ currentIndex: 2, currentEntry: { label: "BBQ" } });
  });

  it("activated mid-game and restarted before the first rotation: the mission end still loads the first entry", async () => {
    const mgr = new PlaylistManager(dir);
    const pl = await mgr.create("Soak", "sequential", fourEntries);
    await mgr.activate(pl.id);

    const after = await restarted();
    after.mgr.reattached(new Date(Date.now() - 3_600_000));
    after.mgr.onStdoutChunk(missionOver);

    expect(after.rotated.map((e) => e.label)).toEqual(["Skybox"]);
  });

  describe("during the hold", () => {
    async function heldThenRestarted(mode: "sequential" | "shuffle" | "weighted") {
      // A draw that repeats the running entry needs no restart, so no hold: draw another (shuffle Bluedev first,
      // weighted Stonecutter).
      if (mode !== "sequential") vi.spyOn(Math, "random").mockReturnValue(0.3);
      const serverStartedAt = new Date(Date.now() - 15 * 60_000);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
      const mgr = new PlaylistManager(dir);
      const pl = await mgr.create("Soak", mode, fourEntries);
      await mgr.activate(pl.id);
      mgr.consumeInitialSync();
      mgr.humansFn = () => 1;
      mgr.sendCommandFn = async () => "";
      mgr.onStdoutChunk(missionOver);
      mgr.onStdoutChunk("Opening level 'skybox.d3l'...\n");
      await vi.advanceTimersByTimeAsync(3_000); // $wait on
      const held = mgr.getStatus().holdEntry!;
      expect(held).not.toBeNull();
      await saved(
        (s) => s.currentIndex === mgr.getStatus().currentIndex && (s.pending as { kind?: string } | null)?.kind === "hold",
      );
      mgr.removeAllListeners();

      const after = await restarted();
      after.mgr.humansFn = () => 1;
      return { held, after, serverStartedAt };
    }

    for (const mode of ["sequential", "shuffle", "weighted"] as const) {
      it(`${mode}: the restart into the held entry happens once the console is back, with no second hold`, async () => {
        const { held, after, serverStartedAt } = await heldThenRestarted(mode);
        expect(after.rotated).toHaveLength(0);

        expect(after.mgr.reattached(serverStartedAt)).toBe(true);

        expect(after.rotated.map((e) => e.id)).toEqual([held.id]);
        expect(after.mgr.getStatus()).toMatchObject({ status: "restarting", holdEntry: null, currentEntry: { id: held.id } });
        expect(after.sent).not.toContain("$wait off"); // the server quits held
      });
    }

    it("a rotation called off after the restart lets the held players go", async () => {
      const { after, serverStartedAt } = await heldThenRestarted("sequential");
      after.mgr.reattached(serverStartedAt);
      after.mgr.rotationSkipped();
      expect(after.sent).toContain("$wait off");
      expect(after.mgr.getStatus().status).toBe("active");
    });

    it("then the playlist goes on from the held entry", async () => {
      const { held, after, serverStartedAt } = await heldThenRestarted("sequential");
      after.mgr.reattached(serverStartedAt);
      after.mgr.markRotationComplete();
      after.mgr.humansFn = () => 0; // nobody on: no hold before the next one
      after.mgr.onStdoutChunk(missionOver);
      expect(held.label).toBe("Stonecutter");
      expect(after.rotated.map((e) => e.label)).toEqual(["Stonecutter", "BBQ"]);
    });
  });

  describe("while a rotation's restart is under way", () => {
    /** A rotation into Stonecutter handed to the launcher; the restart is not healthy yet. Returns the hand-off time. */
    async function restarting(): Promise<number> {
      const mgr = new PlaylistManager(dir);
      const pl = await mgr.create("Soak", "sequential", fourEntries);
      await mgr.update(pl.id, { holdSeconds: 0 });
      await mgr.activate(pl.id);
      mgr.consumeInitialSync();
      const handedOver = Date.now();
      mgr.onStdoutChunk(missionOver);
      expect(mgr.getStatus()).toMatchObject({ status: "restarting", currentEntry: { label: "Stonecutter" } });
      await saved((s) => s.currentIndex === 1 && (s.pending as { kind?: string } | null)?.kind === "restart");
      mgr.removeAllListeners();
      return handedOver;
    }

    it("the re-attached server is the restart's: it runs the entry, and the next mission end goes past it", async () => {
      const handedOver = await restarting();
      const after = await restarted();

      expect(after.mgr.reattached(new Date(handedOver + 1_500))).toBe(false);
      after.mgr.onStdoutChunk(missionOver);

      expect(after.rotated.map((e) => e.label)).toEqual(["BBQ"]);
      await saved((s) => s.currentIndex === 2 && (s.pending as { kind?: string } | null)?.kind === "restart");
    });

    it("the re-attached server is the old one (it was not stopped yet): the restart is carried out", async () => {
      const handedOver = await restarting();
      const after = await restarted();

      expect(after.mgr.reattached(new Date(handedOver - 15 * 60_000))).toBe(true);

      expect(after.rotated.map((e) => e.label)).toEqual(["Stonecutter"]);
    });

    it("no server is left to re-attach to: the next launch starts the entry", async () => {
      await restarting();
      const after = await restarted();

      expect(after.mgr.consumeInitialSync()?.label).toBe("Stonecutter");
      after.mgr.onStdoutChunk(missionOver);
      expect(after.rotated.map((e) => e.label)).toEqual(["BBQ"]);
    });

    it("no server is left, and Pyrodeck carries the restart out at startup: once, and the next mission end goes past it", async () => {
      await restarting();
      const after = await restarted();

      expect(after.mgr.rotationToResume()?.label).toBe("Stonecutter");
      expect(after.mgr.resumeRotation()).toBe(true);
      expect(after.mgr.resumeRotation()).toBe(false);
      expect(after.mgr.consumeInitialSync()).toBeNull();

      expect(after.rotated.map((e) => e.label)).toEqual(["Stonecutter"]);
      expect(after.mgr.getStatus()).toMatchObject({ status: "restarting", currentEntry: { label: "Stonecutter" } });
      after.mgr.markRotationComplete();
      after.mgr.onStdoutChunk(missionOver);
      expect(after.rotated.map((e) => e.label)).toEqual(["Stonecutter", "BBQ"]);
    });

    it("a re-attached server settles the restart first: nothing is left to resume", async () => {
      const handedOver = await restarting();
      const after = await restarted();
      after.mgr.reattached(new Date(handedOver + 1_500));

      expect(after.mgr.rotationToResume()).toBeNull();
      expect(after.mgr.resumeRotation()).toBe(false);
      expect(after.rotated).toEqual([]);
    });
  });

  describe("resumed at startup with no server", () => {
    async function savedState(state: Record<string, unknown>): Promise<void> {
      const mgr = new PlaylistManager(dir);
      const pl = await mgr.create("Soak", "sequential", fourEntries);
      await fs.writeFile(
        path.join(dir, "playlist-state.json"),
        JSON.stringify({ activePlaylistId: pl.id, currentIndex: 1, shuffleOrder: null, paused: null, ...state }),
      );
    }

    it("a hold: the restart into the held entry is made at once, with no second hold and no $wait", async () => {
      await savedState({ pending: { kind: "hold", since: Date.now() - 5_000 } });
      const after = await restarted();
      after.mgr.humansFn = () => 1;

      expect(after.mgr.resumeRotation()).toBe(true);

      expect(after.rotated.map((e) => e.label)).toEqual(["Stonecutter"]);
      expect(after.mgr.getStatus()).toMatchObject({ status: "restarting", holdEntry: null });
      after.mgr.rotationSkipped();
      expect(after.sent).toEqual([]);
    });

    it("a paused playlist is not resumed, whatever was under way", async () => {
      await savedState({ paused: { reason: "Paused.", at: Date.now() }, pending: { kind: "restart", since: Date.now() } });
      const after = await restarted();

      expect(after.mgr.rotationToResume()).toBeNull();
      expect(after.mgr.resumeRotation()).toBe(false);
      expect(after.rotated).toEqual([]);
      expect(after.mgr.getStatus()).toMatchObject({ status: "paused", currentEntry: { label: "Stonecutter" } });
    });

    it("an activation is left to the next launch, which loads the entry", async () => {
      await savedState({ currentIndex: 0, pending: { kind: "activation", since: Date.now() } });
      const after = await restarted();

      expect(after.mgr.resumeRotation()).toBe(false);
      expect(after.mgr.consumeInitialSync()?.label).toBe("Skybox");
    });

    it("the saved state alone tells what a server would resume", async () => {
      await savedState({ pending: { kind: "restart", since: Date.now() } });
      expect((await savedRotationToResume(dir, path.join(dir, "playlist-state.json")))?.label).toBe("Stonecutter");
      expect(await savedRotationToResume(dir, path.join(dir, "missing.json"))).toBeNull();
    });
  });
});

// ---------------------------------------------------------------------------
// Levels in an entry, moves inside a mission, the hold's `$players`, votes
// ---------------------------------------------------------------------------

const FURY: MissionLevels = { numLevels: 6, levels: FURY_LEVELS.map((file, i) => ({ number: i + 1, file })) };
const PILLARS: MissionLevels = { numLevels: 1, levels: [{ number: 1, file: "Pillars.d3l" }] };
const MISSION_LEVELS: Record<string, MissionLevels> = { "fury.mn3": FURY, "pillars.mn3": PILLARS };

/** A `$players` reply listing `names` after the server itself. */
function playersReply(names: string[]): string {
  return ["PNum Name", "00: -Server-", ...names.map((n, i) => `${String(i + 1).padStart(2, "0")}: ${n}`), ""].join("\n");
}

interface LevelsRig {
  mgr: PlaylistManager;
  sent: string[];
  rotated: PlaylistEntry[];
  /** Who `$players` lists. */
  listed: string[];
  /** The roster (humansFn), fed by humansSeenFn. */
  roster: Set<string>;
  open(file: string): void;
  end(): void;
  missionOver(): void;
  says(): string[];
}

/**
 * A playlist launched into its first entry: missions are read from MISSION_LEVELS (others cannot be read), the
 * console records each command and answers `$players` with `listed`, and the roster counts `humans` names.
 */
async function levelsRig(
  entries: Omit<PlaylistEntry, "id">[],
  opts: {
    hold?: number;
    humans?: string[];
    voting?: { enabled: boolean; preAnnounceSeconds: number; voteOpenSeconds: number; optionCount: number };
    dir?: string;
    launch?: boolean;
  } = {},
): Promise<LevelsRig> {
  const mgr = opts.dir ? new PlaylistManager(opts.dir) : await makeManager();
  mgr.missionLevelsFn = async (m) => MISSION_LEVELS[m.toLowerCase()] ?? null;
  const pl = await mgr.create("Levels", "sequential", entries);
  await mgr.update(pl.id, { holdSeconds: opts.hold ?? 0, ...(opts.voting ? { voting: opts.voting } : {}) });
  await mgr.activate(pl.id);
  await mgr.levelsLoaded();
  if (opts.launch !== false) {
    mgr.consumeInitialSync();
    mgr.serverStarting(); // the server instance, as the process spawns
  }
  const rig: LevelsRig = {
    mgr,
    sent: [],
    rotated: [],
    listed: [],
    roster: new Set(opts.humans ?? []),
    open: (file) => mgr.onStdoutChunk(`Opening level '${file}'...\n`),
    end: () => mgr.onStdoutChunk("Ending level.2026-12-07 20:00:00.000 DEBUG [1] [MultiSendLevelEnded@3587] Sending level ended!\n"),
    missionOver: () => mgr.onStdoutChunk("Mission over.  Looping back to first level in mission file.\n"),
    says: () => rig.sent.filter((c) => c.startsWith("say ")),
  };
  mgr.sendCommandFn = async (cmd: string) => {
    rig.sent.push(cmd);
    return cmd === "$players" ? playersReply(rig.listed) : "";
  };
  mgr.humansFn = () => rig.roster.size;
  mgr.humansSeenFn = (names) => names.forEach((n) => rig.roster.add(n));
  mgr.on("rotate", (e: PlaylistEntry) => rig.rotated.push(e));
  return rig;
}

const furyLevel = (label: string, startingLevel: number, endLevel = startingLevel) => ({
  label,
  missionName: "Fury.mn3",
  startingLevel,
  endLevel,
});

describe("PlaylistManager — levels in an entry", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("an entry ends when its last level ends; the mission's later levels are not played", async () => {
    const r = await levelsRig([furyLevel("Fury 1-2", 1, 2), { label: "Pillars", missionName: "pillars.mn3" }]);
    r.open("TheCore.d3l");
    expect(r.mgr.getStatus().levelNumber).toBe(1);
    r.end();
    r.open("HalfPipe.d3l");
    expect(r.rotated).toEqual([]);
    expect(r.mgr.getStatus().levelNumber).toBe(2);

    r.end();

    expect(r.rotated.map((e) => e.label)).toEqual(["Pillars"]);
    expect(r.mgr.getStatus().status).toBe("restarting");
  });

  it("an entry without an endLevel ends with its mission, once", async () => {
    const r = await levelsRig([
      { label: "Fury from 5", missionName: "fury.mn3", startingLevel: 5 },
      { label: "Pillars", missionName: "pillars.mn3" },
    ]);
    r.open("Taurus.d3l");
    r.end();
    r.open("Paranoia.d3l");
    expect(r.rotated).toEqual([]);
    r.end();
    r.missionOver();
    expect(r.rotated.map((e) => e.label)).toEqual(["Pillars"]);
  });

  it("a mission whose last level branches back still ends the entry, with no 'Mission over.'", async () => {
    // Stock missions such as Dementia and Fury give their last level BRANCH 1: the server loads level 1 again as an
    // ordinary level change and never prints "Mission over.".
    const r = await levelsRig([
      { label: "Fury", missionName: "fury.mn3" },
      { label: "Pillars", missionName: "pillars.mn3" },
    ]);
    r.open("Taurus.d3l");
    r.end();
    r.open("Paranoia.d3l");
    expect(r.rotated).toEqual([]);

    r.end();
    expect(r.rotated.map((e) => e.label)).toEqual(["Pillars"]);
    r.open("TheCore.d3l");
    expect(r.rotated.map((e) => e.label)).toEqual(["Pillars"]);
  });

  it("counts the level from the entry's first when the mission cannot be read", async () => {
    const r = await levelsRig([
      { label: "Custom 2-3", missionName: "custom.mn3", startingLevel: 2, endLevel: 3 },
      { label: "Pillars", missionName: "pillars.mn3" },
    ]);
    r.open("whatever.d3l");
    expect(r.mgr.getStatus().levelNumber).toBe(2);
    r.end();
    r.open("next.d3l");
    expect(r.mgr.getStatus().levelNumber).toBe(3);
    expect(r.rotated).toEqual([]);
    r.end();
    expect(r.rotated.map((e) => e.label)).toEqual(["Pillars"]);
  });

  it("follows the level list through a loop back to the mission's first level", async () => {
    const r = await levelsRig([{ label: "Fury", missionName: "fury.mn3" }]);
    r.open("Paranoia.d3l");
    expect(r.mgr.getStatus().levelNumber).toBe(6);
    r.open("TheCore.d3l");
    expect(r.mgr.getStatus().levelNumber).toBe(1);
  });

  it("the vote and the 'Game ending' lines run on the entry's last level only", async () => {
    const r = await levelsRig([furyLevel("Fury 1-2", 1, 2), { label: "Pillars", missionName: "pillars.mn3" }], {
      voting: { enabled: true, preAnnounceSeconds: 60, voteOpenSeconds: 30, optionCount: 1 },
    });
    r.open("TheCore.d3l");
    r.mgr.parseAndAnchorFromNetgameinfo("Time Left: 0:12\nTime Limit: 5 minutes\nGoal: None\n");
    expect(r.mgr.getStatus().status).toBe("active");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(r.says()).toEqual([]);

    r.end();
    r.open("HalfPipe.d3l");
    r.mgr.parseAndAnchorFromNetgameinfo("Time Left: 0:12\nTime Limit: 5 minutes\nGoal: None\n");
    expect(r.mgr.getStatus().status).toBe("voting");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(r.says()).toContain("say Game ending in 10 seconds!");
  });

  it("without a playlist the 'Game ending' lines run on every level, as before", async () => {
    const mgr = await makeManager();
    const sent: string[] = [];
    mgr.sendCommandFn = async (cmd) => {
      sent.push(cmd);
      return "";
    };
    mgr.onStdoutChunk("Opening level 'TheCore.d3l'...\n");
    mgr.parseAndAnchorFromNetgameinfo("Time Left: 0:12\nTime Limit: 5 minutes\nGoal: None\n");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(sent).toContain("say Game ending in 10 seconds!");
  });
});

describe("PlaylistManager — the next entry in the same mission", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("no restart: the next level is held, the server is sent to the entry's level, and let go when it opens", async () => {
    const r = await levelsRig(
      [furyLevel("Fury L1", 1), furyLevel("Fury L3", 3), { label: "Pillars", missionName: "pillars.mn3" }],
      { hold: 30, humans: ["Pilot42"] },
    );
    const statuses: string[] = [];
    r.mgr.on("statusChanged", () => statuses.push(r.mgr.getStatus().status));
    r.open("TheCore.d3l");

    r.end();
    expect(r.mgr.getStatus()).toMatchObject({ status: "switching", switchEntry: { label: "Fury L3" } });
    expect(statuses).toEqual(["switching"]);
    r.open("HalfPipe.d3l");
    // Held at once; the warp waits for the human, who is still on the score screen or loading.
    expect(r.sent).toEqual(["$wait on", sayToAll("Changing to Fury L3. One more level load, stay connected.")]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(r.sent.filter((c) => c.startsWith("$warp"))).toEqual([]);
    expect(r.sent.filter((c) => c === "$players").length).toBeGreaterThan(5);
    r.listed = ["Pilot42"]; // back in the level
    await vi.advanceTimersByTimeAsync(3_000);
    expect(r.sent.at(-1)).toBe("$warp 3");

    r.end(); // the warp ends the level
    expect(r.mgr.getStatus().status).toBe("switching");
    r.open("InfernalBolt.d3l");

    expect(r.sent.at(-1)).toBe("$wait off");
    expect(r.mgr.getStatus()).toMatchObject({
      status: "active",
      currentEntry: { label: "Fury L3" },
      levelNumber: 3,
      switchEntry: null,
    });
    expect(r.rotated).toEqual([]);

    // Its level ends: the next entry is in another mission, so the hold and the restart.
    r.end();
    expect(r.mgr.getStatus()).toMatchObject({ status: "holding", holdEntry: { label: "Pillars" } });
  });

  it("a re-attached server's console, which runs the level messages together on one line", async () => {
    // As Matcen 0.10.22 sent them over the console (2026-12-07), load progress shortened.
    const r = await levelsRig([furyLevel("Fury L1", 1), furyLevel("Fury L5-6", 5, 6)]);
    const console = (text: string) => r.mgr.onStdoutChunk(`${text}\n`);
    console("Opening level 'TheCore.d3l'...Fury level 1 100 Percent Complete*Alpha[BOT] has joined the Anarchy");

    console("Ending level.Opening level 'HalfPipe.d3l'...Downloading mission data...Fury level 2 1 Percent Complete");
    expect(r.mgr.getStatus()).toMatchObject({ status: "switching", switchEntry: { label: "Fury L5-6" } });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(r.sent.at(-1)).toBe("$warp 5");
    console("Ending level.Opening level 'Taurus.d3l'...Downloading mission data...");
    expect(r.mgr.getStatus()).toMatchObject({ status: "active", currentEntry: { label: "Fury L5-6" }, levelNumber: 5 });

    console("Ending level.Opening level 'Paranoia.d3l'...Downloading mission data...");
    expect(r.mgr.getStatus()).toMatchObject({ status: "active", currentEntry: { label: "Fury L5-6" }, levelNumber: 6 });

    // The mission ends and loops back to level 1, Fury L1's level: no warp.
    const warps = r.sent.filter((c) => c.startsWith("$warp")).length;
    console(
      "Ending level.Mission over.  Looping back to first level in mission file." +
        "Opening level 'TheCore.d3l'...Downloading mission data...",
    );
    expect(r.mgr.getStatus()).toMatchObject({ status: "active", currentEntry: { label: "Fury L1" }, levelNumber: 1 });
    expect(r.sent.filter((c) => c.startsWith("$warp")).length).toBe(warps);
    expect(r.rotated).toEqual([]);
  });

  it("with nobody on, the warp goes once the level has settled", async () => {
    const r = await levelsRig([furyLevel("Fury L1", 1), furyLevel("Fury L3", 3)]);
    r.open("TheCore.d3l");
    r.end();
    r.open("HalfPipe.d3l");
    expect(r.sent).toEqual(["$wait on", sayToAll("Changing to Fury L3. One more level load, stay connected.")]);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(r.sent.at(-1)).toBe("$warp 3");
    expect(r.sent).not.toContain("$players");
  });

  it("someone who never comes back: the warp goes after the players' wait", async () => {
    const r = await levelsRig([furyLevel("Fury L1", 1), furyLevel("Fury L3", 3)], { humans: ["Pilot42", "Gold-5 Leader"] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    r.open("TheCore.d3l");
    r.end();
    r.open("HalfPipe.d3l");
    r.listed = ["Pilot42"]; // one of two back
    await vi.advanceTimersByTimeAsync(44_999);
    expect(r.sent.filter((c) => c.startsWith("$warp"))).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.sent.at(-1)).toBe("$warp 3");
    expect(warn.mock.calls[0][0]).toContain("1 of 2 players back");
  });

  it("nothing to warp when the level the server loads next is the entry's first", async () => {
    const r = await levelsRig([furyLevel("Fury 1-2", 1, 2), furyLevel("Fury 3-6", 3, 6)]);
    r.open("TheCore.d3l");
    r.end();
    r.open("HalfPipe.d3l");
    r.end();
    expect(r.mgr.getStatus().status).toBe("switching");
    r.open("InfernalBolt.d3l");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(r.mgr.getStatus()).toMatchObject({ status: "active", currentEntry: { label: "Fury 3-6" } });
    expect(r.sent.filter((c) => c.startsWith("$wait") || c.startsWith("$warp"))).toEqual([]);
    expect(r.rotated).toEqual([]);
  });

  it("an entry from the mission's last level moves to an earlier one after the loop back", async () => {
    const r = await levelsRig([furyLevel("Fury L6", 6), furyLevel("Fury L2", 2)]);
    r.open("Paranoia.d3l");
    r.end();
    r.missionOver();
    r.open("TheCore.d3l");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(r.sent).toContain("$warp 2");
    r.open("HalfPipe.d3l");
    expect(r.mgr.getStatus()).toMatchObject({ status: "active", currentEntry: { label: "Fury L2" }, levelNumber: 2 });
  });

  it("gives up waiting: the warp goes out when no level opens, the players are let go when the target never does", async () => {
    const r = await levelsRig([furyLevel("Fury L1", 1), furyLevel("Fury L3", 3)]);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    r.open("TheCore.d3l");
    r.end();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(r.sent).toContain("$warp 3");
    expect(r.sent).not.toContain("$wait off");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(r.sent.at(-1)).toBe("$wait off");
    expect(r.mgr.getStatus()).toMatchObject({ status: "active", currentEntry: { label: "Fury L3" } });
    expect(r.rotated).toEqual([]);
  });

  it("the operator taking over lets the players go", async () => {
    const r = await levelsRig([furyLevel("Fury L1", 1), furyLevel("Fury L3", 3)]);
    r.open("TheCore.d3l");
    r.end();
    r.open("HalfPipe.d3l");
    await vi.advanceTimersByTimeAsync(3_000);
    r.mgr.cancelHold();
    expect(r.sent.at(-1)).toBe("$wait off");
    expect(r.mgr.getStatus().status).toBe("active");
  });

  it("a console login again mid-switch keeps the `$wait off` owed", async () => {
    const r = await levelsRig([furyLevel("Fury L1", 1), furyLevel("Fury L3", 3)]);
    r.open("TheCore.d3l");
    r.end();
    r.open("HalfPipe.d3l");
    await vi.advanceTimersByTimeAsync(3_000);
    r.mgr.markRotationComplete(); // what a console login without a restart check calls
    r.open("InfernalBolt.d3l");
    expect(r.sent.at(-1)).toBe("$wait off");
  });

  it("another mission after an entry that ended mid-mission: the next level is the hold's", async () => {
    const r = await levelsRig([furyLevel("Fury L1", 1), { label: "Pillars", missionName: "pillars.mn3" }], {
      hold: 30,
      humans: ["Pilot42"],
    });
    r.open("TheCore.d3l");
    r.end();
    expect(r.mgr.getStatus()).toMatchObject({ status: "holding", holdEntry: { label: "Pillars" } });
    r.open("HalfPipe.d3l");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(r.sent).toEqual(["$wait on"]);
    r.mgr.onStdoutChunk("*Pilot42 has joined the Anarchy\n");
    expect(r.says()).toContain(sayToAll("Level over. The server restarts in 30 seconds for Pillars."));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(r.rotated.map((e) => e.label)).toEqual(["Pillars"]);
    expect(r.sent).not.toContain("$warp 1");
  });
});

describe("PlaylistManager — the entry a launch starts", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("is the entry serverStarting() takes: the running one, a rotation's; none without a playlist or before an activation loads", async () => {
    expect((await makeManager()).entryForLaunch()).toBeNull();

    const r = await levelsRig(
      [furyLevel("Fury L1", 1), furyLevel("Fury L3", 3), { label: "Pillars", missionName: "pillars.mn3" }],
      { launch: false },
    );
    // Activated with no server up: the config is the launch's to write (consumeInitialSync), not this.
    expect(r.mgr.entryForLaunch()).toBeNull();
    r.mgr.consumeInitialSync();
    r.mgr.serverStarting();
    expect(r.mgr.entryForLaunch()?.label).toBe("Fury L1");

    // Fury L3 reached by a `$warp` in the same mission: a launch now starts Fury L3.
    r.open("TheCore.d3l");
    r.end();
    r.open("HalfPipe.d3l");
    await vi.advanceTimersByTimeAsync(3_000);
    r.end();
    r.open("InfernalBolt.d3l");
    expect(r.mgr.getStatus()).toMatchObject({ status: "active", runningEntry: { label: "Fury L3" } });
    expect(r.mgr.entryForLaunch()?.label).toBe("Fury L3");

    // A restart into Pillars under way, then paused after it failed: Pillars.
    r.end();
    expect(r.mgr.getStatus().status).toBe("restarting");
    expect(r.mgr.entryForLaunch()?.label).toBe("Pillars");
    r.mgr.pause("The restart failed.");
    expect(r.mgr.entryForLaunch()?.label).toBe("Pillars");
    r.mgr.serverStarting();
    expect(r.mgr.getStatus().runningEntry?.label).toBe("Pillars");

    r.mgr.deactivate();
    expect(r.mgr.entryForLaunch()).toBeNull();
  });
});

describe("PlaylistManager — Stay and late votes", () => {
  const voting = { enabled: true, preAnnounceSeconds: 60, voteOpenSeconds: 30, optionCount: 1 };

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("offers the running entry as one more option, last", async () => {
    const r = await levelsRig(
      [{ label: "Pillars", missionName: "pillars.mn3" }, { label: "Fury", missionName: "fury.mn3" }],
      { voting: { ...voting, optionCount: 9 } },
    );
    const announced: Array<{ options: PlaylistEntry[]; stayId: string | null }> = [];
    r.mgr.on("voteAnnounce", (options: PlaylistEntry[], _ms: number, stayId: string | null) => announced.push({ options, stayId }));
    r.open("Pillars.d3l");
    r.mgr.parseAndAnchorFromNetgameinfo("Time Left: 0:30\nTime Limit: 5 minutes\nGoal: None\n");
    expect(announced).toHaveLength(1);
    expect(announced[0].options.map((o) => o.label)).toEqual(["Fury", "Pillars"]);
    expect(announced[0].stayId).toBe(announced[0].options[1].id);
    expect(r.mgr.getStatus().voteStayId).toBe(announced[0].options[1].id);
  });

  it("no Stay option while the server runs no known entry (activated mid-game)", async () => {
    const r = await levelsRig(sampleEntries, { voting: { ...voting, optionCount: 2 }, launch: false });
    r.mgr.parseAndAnchorFromNetgameinfo("Time Left: 0:30\nTime Limit: 5 minutes\nGoal: None\n");
    expect(r.mgr.getStatus().voteOptions).toHaveLength(2);
    expect(r.mgr.getStatus().voteStayId).toBeNull();
  });

  it("Stay won on a one-level mission: no restart, no warp", async () => {
    const r = await levelsRig([{ label: "Pillars", missionName: "pillars.mn3" }, { label: "Fury", missionName: "fury.mn3" }], {
      voting,
      hold: 30,
      humans: ["Pilot42"],
    });
    const results: boolean[] = [];
    r.mgr.on("voteResult", (_w: PlaylistEntry, _c: number[], stay: boolean) => results.push(stay));
    r.open("Pillars.d3l");
    r.mgr.parseAndAnchorFromNetgameinfo("Time Left: 0:30\nTime Limit: 5 minutes\nGoal: None\n");
    r.mgr.onStdoutChunk("*Pilot42 says: 2\n");

    r.end();
    r.missionOver();
    r.open("Pillars.d3l");

    expect(results).toEqual([true]);
    expect(r.mgr.getStatus()).toMatchObject({ status: "active", currentEntry: { label: "Pillars" } });
    expect(r.rotated).toEqual([]);
    expect(r.sent.filter((c) => c.startsWith("$wait") || c.startsWith("$warp"))).toEqual([]);
  });

  it("Stay won on one level of a longer mission: back to that level by $warp, no restart", async () => {
    const r = await levelsRig([furyLevel("Fury L3", 3), { label: "Pillars", missionName: "pillars.mn3" }], { voting });
    r.open("InfernalBolt.d3l");
    r.mgr.parseAndAnchorFromNetgameinfo("Time Left: 0:30\nTime Limit: 5 minutes\nGoal: None\n");
    r.mgr.onStdoutChunk("*Gold-5 Leader says: 2\n");

    r.end();
    expect(r.mgr.getStatus()).toMatchObject({ status: "switching", switchEntry: { label: "Fury L3" } });
    r.open("Insomniac.d3l");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(r.sent).toContain("$warp 3");
    r.open("InfernalBolt.d3l");
    expect(r.mgr.getStatus()).toMatchObject({ status: "active", currentEntry: { label: "Fury L3" }, levelNumber: 3 });
    expect(r.rotated).toEqual([]);
  });

  it("a number typed after the vote closed gets one reply per player, and not too often", async () => {
    const r = await levelsRig(sampleEntries, { voting: { ...voting, optionCount: 2 } });
    r.mgr.parseAndAnchorFromNetgameinfo("Time Left: 1:00\nTime Limit: 5 minutes\nGoal: None\n");
    expect(r.mgr.getStatus().status).toBe("voting");
    r.mgr.onStdoutChunk("*Pilot42 says: 1\n");
    expect(r.says()).toEqual([]); // the acknowledgement is the server instance's
    await vi.advanceTimersByTimeAsync(30_000); // the vote closes; the level goes on

    const reply = sayToAll("Vote closed: next is Mission B.");
    const replies = () => r.says().filter((c) => c.startsWith("say Vote closed"));
    r.mgr.onStdoutChunk("*Pilot42 says: 2\n");
    expect(replies()).toEqual([reply]);
    expect(reply).toBe("say Vote closed - next is Mission B."); // chat takes no colon
    r.mgr.onStdoutChunk("*Pilot42 says: 2\n");
    r.mgr.onStdoutChunk("*Gold-5 Leader says: 1\n"); // within the gap
    expect(replies()).toEqual([reply]);
    await vi.advanceTimersByTimeAsync(5_000);
    r.mgr.onStdoutChunk("*Gold-5 Leader says: 3\n");
    expect(replies()).toEqual([reply, reply]);
    r.mgr.onStdoutChunk("*Gold-5 Leader says: hello\n");
    expect(replies()).toHaveLength(2);
  });

  it("no reply once the vote's entry runs, nor when no vote was held", async () => {
    const r = await levelsRig(sampleEntries);
    r.mgr.onStdoutChunk("*Pilot42 says: 1\n");
    expect(r.says()).toEqual([]);

    const v = await levelsRig(sampleEntries, { voting: { ...voting, optionCount: 2 } });
    v.mgr.parseAndAnchorFromNetgameinfo("Time Left: 0:30\nTime Limit: 5 minutes\nGoal: None\n");
    v.missionOver(); // tallied and rotated
    v.mgr.markRotationComplete();
    v.mgr.onStdoutChunk("*Pilot42 says: 1\n");
    expect(v.says()).toEqual([]);
  });
});

describe("PlaylistManager — the hold reads `$players`", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function held(listed: string[]): Promise<LevelsRig> {
    const r = await levelsRig(sampleEntries, { hold: 30, humans: ["Gold-5 Leader"] });
    r.listed = listed;
    r.missionOver();
    r.open("a.d3l");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(r.sent).toEqual(["$wait on"]);
    return r;
  }

  it("a human listed back in the level starts the countdown, with no join line (CTF)", async () => {
    const r = await held(["Gold-5 Leader", "Reaper[BOT]"]);
    const seen: string[][] = [];
    r.mgr.humansSeenFn = (names) => seen.push(names);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(r.sent.slice(0, 2)).toEqual(["$wait on", "$players"]);
    expect(r.says()[0]).toBe(sayToAll("Mission over. The server restarts in 30 seconds for Mission B."));
    expect(seen).toEqual([["Gold-5 Leader"]]);
    expect(r.mgr.getStatus().holdEndsAt).not.toBeNull();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(r.rotated.map((e) => e.label)).toEqual(["Mission B"]);
  });

  it("bots listed are not humans back: the countdown waits for the cap", async () => {
    const r = await held(["Reaper[BOT]"]);
    await vi.advanceTimersByTimeAsync(44_000);
    expect(r.says()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(r.says()[0]).toContain("30 seconds");
  });

  it("a human first listed during the countdown gets the opening lines; one already seen does not", async () => {
    const r = await held([]);
    r.mgr.onStdoutChunk("*Gold-5 Leader has joined the Anarchy\n"); // Anarchy: the join line starts it
    expect(r.says()).toHaveLength(2);
    r.listed = ["Gold-5 Leader"];
    await vi.advanceTimersByTimeAsync(5_000);
    expect(r.says()).toHaveLength(2);
    r.listed = ["Gold-5 Leader", "Pilot42"];
    await vi.advanceTimersByTimeAsync(5_000);
    expect(r.says().filter((c) => c.includes("Mission over."))).toEqual([
      sayToAll("Mission over. The server restarts in 30 seconds for Mission B."),
      sayToAll("Mission over. The server restarts in 22 seconds for Mission B."), // the poll 8 s in
    ]);
    expect(r.says().filter((c) => c.includes("To play on"))).toHaveLength(2);
  });

  it("stops reading `$players` when the hold ends", async () => {
    const r = await held(["Gold-5 Leader"]);
    await vi.advanceTimersByTimeAsync(3_000 + 30_000);
    const polls = r.sent.filter((c) => c === "$players").length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.sent.filter((c) => c === "$players").length).toBe(polls);
  });
});

describe("PlaylistManager — the roster poll", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("while nobody is counted near the entry's end, `$players` finds a human the join lines missed, and the hold runs", async () => {
    const r = await levelsRig(sampleEntries, { hold: 30 });
    r.listed = ["Pilot42"]; // reconnected on CTF: no join line
    r.mgr.parseAndAnchorFromNetgameinfo("Time Left: 2:30\nTime Limit: 5 minutes\nGoal: 20 points\n");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.sent).toContain("$players");
    expect([...r.roster]).toEqual(["Pilot42"]);
    r.missionOver();
    expect(r.mgr.getStatus().status).toBe("holding");
  });

  it("is not read while a human is counted, with no hold, or long before a timed level ends", async () => {
    const counted = await levelsRig(sampleEntries, { hold: 30, humans: ["Pilot42"] });
    const noHold = await levelsRig(sampleEntries, { hold: 0 });
    const early = await levelsRig(sampleEntries, { hold: 30 });
    early.mgr.parseAndAnchorFromNetgameinfo("Time Left: 9:00\nTime Limit: 10 minutes\nGoal: 20 points\n");
    await vi.advanceTimersByTimeAsync(60_000);
    for (const r of [counted, noHold, early]) expect(r.sent).not.toContain("$players");
  });
});

describe("PlaylistManager — levels across a Pyrodeck restart", () => {
  let dir: string;
  const realSetImmediate = setImmediate;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "pl-test-"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function saved(want: (state: Record<string, unknown>) => boolean): Promise<void> {
    const deadline = performance.now() + 2_000;
    while (performance.now() < deadline) {
      try {
        if (want(JSON.parse(await fs.readFile(path.join(dir, "playlist-state.json"), "utf-8")))) return;
      } catch {
        // not written yet
      }
      await new Promise<void>((r) => realSetImmediate(r));
    }
  }

  async function restarted(): Promise<LevelsRig> {
    const mgr = new PlaylistManager(dir);
    mgr.missionLevelsFn = async (m) => MISSION_LEVELS[m.toLowerCase()] ?? null;
    await mgr.restoreState();
    await mgr.levelsLoaded();
    const rig: LevelsRig = {
      mgr,
      sent: [],
      rotated: [],
      listed: [],
      roster: new Set(),
      open: (file) => mgr.onStdoutChunk(`Opening level '${file}'...\n`),
      end: () => mgr.onStdoutChunk("Ending level.\n"),
      missionOver: () => mgr.onStdoutChunk("Mission over.  Looping back to first level in mission file.\n"),
      says: () => rig.sent.filter((c) => c.startsWith("say ")),
    };
    mgr.sendCommandFn = async (cmd) => {
      rig.sent.push(cmd);
      return "";
    };
    mgr.on("rotate", (e: PlaylistEntry) => rig.rotated.push(e));
    return rig;
  }

  it("the level number is saved: a re-attached server's entry still ends on its last level", async () => {
    const r = await levelsRig([furyLevel("Fury 1-3", 1, 3), { label: "Pillars", missionName: "pillars.mn3" }], { dir });
    r.open("TheCore.d3l");
    r.end();
    r.open("HalfPipe.d3l");
    await saved((s) => s.levelNumber === 2);
    r.mgr.removeAllListeners();

    const after = await restarted();
    expect(after.mgr.getStatus()).toMatchObject({ levelNumber: 2, currentEntry: { label: "Fury 1-3" } });
    after.end();
    after.open("InfernalBolt.d3l");
    expect(after.rotated).toEqual([]);
    after.end();
    expect(after.rotated.map((e) => e.label)).toEqual(["Pillars"]);
  });

  it("a hold called off leaves the position ahead of the server: a restarted Pyrodeck still knows what it runs", async () => {
    const r = await levelsRig([furyLevel("Fury 1-2", 1, 2), { label: "Pillars", missionName: "pillars.mn3" }], {
      dir,
      hold: 30,
      humans: ["Pilot42"],
    });
    r.open("TheCore.d3l");
    r.end();
    r.open("HalfPipe.d3l");
    r.end();
    r.mgr.cancelHold();
    expect(r.mgr.getStatus()).toMatchObject({ currentEntry: { label: "Pillars" }, runningEntry: { label: "Fury 1-2" } });
    await saved((s) => s.currentIndex === 1 && !s.pending && typeof s.runningEntryId === "string");
    r.mgr.removeAllListeners();

    const after = await restarted();
    expect(after.mgr.getStatus()).toMatchObject({ currentEntry: { label: "Pillars" }, runningEntry: { label: "Fury 1-2" } });
  });

  it("a process started after a failed restart runs the rotation's entry: its levels are read from that mission", async () => {
    const r = await levelsRig([furyLevel("Fury L3", 3), { label: "Pillars", missionName: "pillars.mn3" }], { dir });
    r.open("InfernalBolt.d3l");
    r.end();
    expect(r.rotated.map((e) => e.label)).toEqual(["Pillars"]);
    r.mgr.pause("The restart into Pillars failed.");
    r.mgr.clearCurrentLevel();
    r.mgr.serverStarting(); // the operator launches it by hand: the config names Pillars
    expect(r.mgr.getStatus().runningEntry?.label).toBe("Pillars");
    r.open("Pillars.d3l");
    expect(r.mgr.getStatus().levelNumber).toBe(1);
  });

  it("a switch under way: the re-attached server is sent to the entry's level and let go there", async () => {
    const r = await levelsRig([furyLevel("Fury L1", 1), furyLevel("Fury L3", 3)], { dir });
    r.open("TheCore.d3l");
    r.end();
    await saved((s) => (s.pending as { kind?: string } | null)?.kind === "switch" && s.currentIndex === 1);
    r.mgr.removeAllListeners();

    const after = await restarted();
    expect(after.mgr.rotationToResume()?.label).toBe("Fury L3");
    expect(after.mgr.reattached(new Date(Date.now() - 60_000))).toBe(true);
    expect(after.sent).toEqual(["$wait on", sayToAll("Changing to Fury L3. One more level load, stay connected."), "$warp 3"]);
    after.open("InfernalBolt.d3l");
    expect(after.sent.at(-1)).toBe("$wait off");
    expect(after.mgr.getStatus()).toMatchObject({ status: "active", currentEntry: { label: "Fury L3" }, levelNumber: 3 });
    expect(after.rotated).toEqual([]);
  });

  it("a switch under way and no server left: the launch starts the entry", async () => {
    const r = await levelsRig([furyLevel("Fury L1", 1), furyLevel("Fury L3", 3)], { dir });
    r.open("TheCore.d3l");
    r.end();
    await saved((s) => (s.pending as { kind?: string } | null)?.kind === "switch");
    r.mgr.removeAllListeners();

    const after = await restarted();
    expect(after.mgr.resumeRotation()).toBe(true);
    expect(after.rotated.map((e) => e.label)).toEqual(["Fury L3"]);
  });
});

describe("PlaylistManager — a hold's wait across a console login", () => {
  it("a console login during the hold keeps its `$wait off` owed", async () => {
    vi.useFakeTimers();
    try {
      const r = await levelsRig(sampleEntries, { hold: 30, humans: ["Pilot42"] });
      r.missionOver();
      r.open("a.d3l");
      await vi.advanceTimersByTimeAsync(3_000);
      r.mgr.markRotationComplete();
      r.mgr.cancelHold();
      expect(r.sent).toContain("$wait off");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("PlaylistManager — activated on a running server", () => {
  const voting = { enabled: true, preAnnounceSeconds: 60, voteOpenSeconds: 30, optionCount: 2 };
  const oneMinuteLeft = "Time Left: 1:00\nTime Limit: 5 minutes\nGoal: None\n";

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  for (const mode of ["sequential", "shuffle", "weighted"] as const) {
    it(`${mode}: the vote offers the first entry first, so a vote nobody casts starts the playlist there`, async () => {
      const mgr = await makeManager();
      const pl = await mgr.create("p", mode, sampleEntries);
      await mgr.update(pl.id, { holdSeconds: 0, voting });
      await mgr.activate(pl.id);
      const rotated: PlaylistEntry[] = [];
      mgr.on("rotate", (e: PlaylistEntry) => rotated.push(e));

      mgr.parseAndAnchorFromNetgameinfo(oneMinuteLeft);
      const options = mgr.getStatus().voteOptions;
      expect(options[0].label).toBe("Mission A");
      expect(options).toHaveLength(2);
      expect(new Set(options.map((o) => o.id)).size).toBe(2);
      expect(mgr.getStatus().voteStayId).toBeNull();
      await vi.advanceTimersByTimeAsync(30_000); // the vote closes with no votes

      mgr.onStdoutChunk("Ending level.\n");
      mgr.onStdoutChunk("Mission over.  Looping back to first level in mission file.\n");
      expect(rotated.map((e) => e.label)).toEqual(["Mission A"]);
    });
  }

  it("the first level end loads the first entry, with no 'Mission over.' (a mission whose last level branches back)", async () => {
    const r = await levelsRig(sampleEntries, { launch: false });
    r.end();
    expect(r.rotated.map((e) => e.label)).toEqual(["Mission A"]);
    expect(r.mgr.getStatus().status).toBe("restarting");
    for (const file of FURY_LEVELS) {
      r.open(file);
      r.end();
    }
    expect(r.rotated.map((e) => e.label)).toEqual(["Mission A"]);
  });

  it("a 'Mission over.' after that level end does not rotate a second time", async () => {
    const r = await levelsRig(sampleEntries, { launch: false });
    r.end();
    r.missionOver();
    r.open("TheCore.d3l");
    expect(r.rotated.map((e) => e.label)).toEqual(["Mission A"]);
    r.mgr.markRotationComplete();
    expect(r.mgr.getStatus()).toMatchObject({ status: "active", runningEntry: { label: "Mission A" } });
  });

  it("a vote still open at that level end is tallied, and its first option wins with no votes", async () => {
    const r = await levelsRig(sampleEntries, { launch: false, voting });
    r.mgr.parseAndAnchorFromNetgameinfo(oneMinuteLeft);
    expect(r.mgr.getStatus().status).toBe("voting");
    r.end();
    r.open("HalfPipe.d3l");
    expect(r.rotated.map((e) => e.label)).toEqual(["Mission A"]);
  });

  it("with a human on, the rotation at that level end holds first", async () => {
    const r = await levelsRig(sampleEntries, { launch: false, hold: 30, humans: ["Pilot42"] });
    r.end();
    expect(r.mgr.getStatus()).toMatchObject({ status: "holding", holdEntry: { label: "Mission A" } });
    r.missionOver();
    r.open("TheCore.d3l");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(r.sent).toEqual(["$wait on"]);
    r.mgr.onStdoutChunk("*Pilot42 has joined the Anarchy\n");
    expect(r.says()[0]).toContain("The server restarts in 30 seconds for Mission A.");
    expect(r.rotated).toEqual([]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(r.rotated.map((e) => e.label)).toEqual(["Mission A"]);
  });

  it("activated with no server running, the launch loads the first entry and a level end does not rotate", async () => {
    const r = await levelsRig(sampleEntries); // consumeInitialSync, as the launch does
    r.open("a.d3l");
    r.end();
    r.open("a2.d3l");
    expect(r.rotated).toEqual([]);
    expect(r.mgr.getStatus()).toMatchObject({ status: "active", runningEntry: { label: "Mission A" } });
  });
});

describe("PlaylistManager — a vote thrown away", () => {
  const voting = { enabled: true, preAnnounceSeconds: 60, voteOpenSeconds: 30, optionCount: 2 };

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("a level change inside the entry leaves the position where the vote found it", async () => {
    const mgr = await makeManager();
    const pl = await mgr.create("p", "sequential", [
      { label: "Mission A", missionName: "a.mn3", startingLevel: 1, endLevel: 2 },
      { label: "Mission B", missionName: "b.mn3" },
      { label: "Mission C", missionName: "c.mn3" },
    ]);
    await mgr.update(pl.id, { holdSeconds: 0, voting });
    await mgr.activate(pl.id);
    mgr.consumeInitialSync(); // launched into Mission A; the level number is not known, so a vote runs on every level
    const rotated: PlaylistEntry[] = [];
    mgr.on("rotate", (e: PlaylistEntry) => rotated.push(e));

    mgr.parseAndAnchorFromNetgameinfo("Time Left: 1:00\nTime Limit: 5 minutes\nGoal: None\n");
    expect(mgr.getStatus().voteOptions.map((o) => o.label)).toEqual(["Mission B", "Mission C", "Mission A"]);
    mgr.onStdoutChunk("*Pilot42 says: 2\n");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mgr.getStatus().currentEntry?.label).toBe("Mission C"); // the winner comes next

    mgr.onStdoutChunk("Ending level.\n");
    mgr.onStdoutChunk("Opening level 'a2.d3l'...\n");
    expect(rotated).toEqual([]);
    expect(mgr.getStatus()).toMatchObject({ currentIndex: 0, currentEntry: { label: "Mission A" } });

    mgr.onStdoutChunk("Mission over.  Looping back to first level in mission file.\n");
    expect(rotated.map((e) => e.label)).toEqual(["Mission B"]);
  });
});

describe("PlaylistManager — a server process stopped and started", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** The server instance's side of a stop by hand: the hold or switch is called off, the console goes, the process stops. */
  function stopByHand(r: LevelsRig): void {
    r.mgr.cancelHold();
    r.mgr.sendCommandFn = null;
    r.mgr.clearCurrentLevel();
  }

  /** A console (the rig's) that answers `$netgameinfo` with `reply`. */
  function answerNetgameinfo(r: LevelsRig, reply: string): void {
    r.mgr.sendCommandFn = async (cmd: string) => {
      r.sent.push(cmd);
      return cmd === "$netgameinfo" ? reply : cmd === "$players" ? playersReply(r.listed) : "";
    };
  }

  it("by hand, mid-level: the old process's vote timer opens no vote, and the next vote offers the entries after the running one", async () => {
    const r = await levelsRig(
      [
        furyLevel("Fury 3-5", 3, 5),
        { label: "Pillars", missionName: "pillars.mn3" },
        { label: "Mission B", missionName: "b.mn3" },
        { label: "Mission C", missionName: "c.mn3" },
      ],
      { voting: { enabled: true, preAnnounceSeconds: 120, voteOpenSeconds: 60, optionCount: 2 }, launch: false },
    );
    const announced: string[][] = [];
    r.mgr.on("voteAnnounce", (options: PlaylistEntry[]) => announced.push(options.map((o) => o.label)));
    answerNetgameinfo(r, "Time Left: 3:00\nTime Limit: 10 minutes\nGoal: None\n");
    r.open("Bedlam.d3l");
    await vi.advanceTimersByTimeAsync(5_000); // anchored: a vote in 60 s
    await vi.advanceTimersByTimeAsync(9_000);

    stopByHand(r);
    expect(r.mgr.getStatus().gameEndAt).toBeNull();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(r.mgr.consumeInitialSync()?.label).toBe("Fury 3-5");
    r.mgr.serverStarting();
    const sentBefore = r.sent.length;
    answerNetgameinfo(r, "Time Left: 10:00\nTime Limit: 10 minutes\nGoal: None\n");
    r.open("InfernalBolt.d3l");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(r.sent.slice(sentBefore)).toEqual(["$netgameinfo"]); // the new process's first level queries again
    await vi.advanceTimersByTimeAsync(120_000);
    expect(announced).toEqual([]);
    expect(r.mgr.getStatus().status).toBe("active");

    r.end();
    r.open("Insomniac.d3l");
    r.end();
    r.open("Taurus.d3l");
    expect(r.mgr.getStatus().levelNumber).toBe(5);
    await vi.advanceTimersByTimeAsync(5_000 + 480_000);
    expect(announced).toEqual([["Pillars", "Mission B", "Fury 3-5"]]);
  });

  it("by hand after a vote closed while an activation was pending: the launch loads the first entry", async () => {
    const r = await levelsRig(sampleEntries, {
      voting: { enabled: true, preAnnounceSeconds: 60, voteOpenSeconds: 30, optionCount: 2 },
      launch: false,
    });
    r.mgr.parseAndAnchorFromNetgameinfo("Time Left: 1:00\nTime Limit: 5 minutes\nGoal: None\n");
    r.mgr.onStdoutChunk("*Pilot42 says: 2\n");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(r.mgr.getStatus().currentEntry?.label).not.toBe("Mission A");

    stopByHand(r);
    expect(r.mgr.getStatus().currentEntry?.label).toBe("Mission A");
    expect(r.mgr.consumeInitialSync()?.label).toBe("Mission A");
    r.mgr.serverStarting();
    r.mgr.onStdoutChunk("*Pilot42 says: 1\n"); // the vote was thrown away: nothing to reply
    expect(r.says().filter((c) => c.startsWith("say Vote closed"))).toEqual([]);
  });

  it("a crash during the hold keeps the hold, and the rotation goes on", async () => {
    const r = await levelsRig(sampleEntries, { hold: 30, humans: ["Pilot42"] });
    r.missionOver();
    r.open("a.d3l");
    await vi.advanceTimersByTimeAsync(3_000);
    r.mgr.onStdoutChunk("*Pilot42 has joined the Anarchy\n");
    r.mgr.clearCurrentLevel();
    r.mgr.serverStarting(); // the supervisor's relaunch
    expect(r.mgr.getStatus()).toMatchObject({ status: "holding", holdEntry: { label: "Mission B" } });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(r.rotated.map((e) => e.label)).toEqual(["Mission B"]);
  });

  it("a rotation's own stop and start completes as before, after a vote", async () => {
    const r = await levelsRig(sampleEntries, {
      voting: { enabled: true, preAnnounceSeconds: 60, voteOpenSeconds: 30, optionCount: 2 },
    });
    answerNetgameinfo(r, "Time Left: 1:00\nTime Limit: 5 minutes\nGoal: None\n");
    r.open("a.d3l");
    await vi.advanceTimersByTimeAsync(5_000); // anchored: the vote opens
    expect(r.mgr.getStatus().voteOptions.map((o) => o.label)).toEqual(["Mission B", "Mission C", "Mission A"]);
    r.mgr.onStdoutChunk("*Pilot42 says: 2\n");
    await vi.advanceTimersByTimeAsync(30_000);
    r.end();
    r.missionOver();
    expect(r.rotated.map((e) => e.label)).toEqual(["Mission C"]);

    r.mgr.sendCommandFn = null;
    r.mgr.clearCurrentLevel(); // the launcher stops the old process
    expect(r.mgr.getStatus()).toMatchObject({ status: "restarting", currentEntry: { label: "Mission C" } });
    r.mgr.serverStarting(); // and starts the new one
    expect(r.mgr.getStatus()).toMatchObject({ status: "restarting", runningEntry: { label: "Mission C" } });
    r.open("c.d3l");
    r.mgr.markRotationComplete();
    expect(r.mgr.getStatus()).toMatchObject({ status: "active", currentEntry: { label: "Mission C" }, levelNumber: 1 });

    r.missionOver();
    expect(r.rotated.map((e) => e.label)).toEqual(["Mission C", "Mission A"]);
  });
});

describe("PlaylistManager — a rotation the launcher skips", () => {
  const oneMinuteLeft = "Time Left: 1:00\nTime Limit: 5 minutes\nGoal: None\n";
  const realSetImmediate = setImmediate;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("activated on a running server and the first entry skipped: the next level end loads the entry after it", async () => {
    const r = await levelsRig(sampleEntries, { launch: false });
    r.end();
    expect(r.rotated.map((e) => e.label)).toEqual(["Mission A"]);
    r.mgr.rotationSkipped(); // e.g. Mission A does not support the profile's game type
    expect(r.mgr.getStatus()).toMatchObject({ status: "active", currentEntry: { label: "Mission B" }, runningEntry: null });

    r.open("HalfPipe.d3l");
    r.end();
    expect(r.rotated.map((e) => e.label)).toEqual(["Mission A", "Mission B"]);
  });

  it("a vote before that level end offers the entry after the skipped one first, and with no votes loads it", async () => {
    const r = await levelsRig(sampleEntries, {
      launch: false,
      voting: { enabled: true, preAnnounceSeconds: 60, voteOpenSeconds: 30, optionCount: 3 },
    });
    r.end();
    r.mgr.rotationSkipped();
    r.open("HalfPipe.d3l");
    r.mgr.parseAndAnchorFromNetgameinfo(oneMinuteLeft);
    expect(r.mgr.getStatus().voteOptions.map((o) => o.label)).toEqual(["Mission B", "Mission C", "Mission A"]);
    expect(r.mgr.getStatus().voteStayId).toBeNull();
    await vi.advanceTimersByTimeAsync(30_000); // closes with no votes

    r.end();
    r.open("TheCore.d3l");
    expect(r.rotated.map((e) => e.label)).toEqual(["Mission A", "Mission B"]);
  });

  it("a one-entry playlist whose entry is always skipped offers it once per level end, and no more", async () => {
    const r = await levelsRig([{ label: "Only", missionName: "only.mn3" }], { launch: false });
    r.end();
    r.mgr.rotationSkipped();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(r.rotated.map((e) => e.label)).toEqual(["Only"]);
    r.open("HalfPipe.d3l");
    r.end();
    r.mgr.rotationSkipped();
    expect(r.rotated.map((e) => e.label)).toEqual(["Only", "Only"]);
    expect(r.mgr.getStatus().status).toBe("active");
  });

  it("is saved as an activation: a restarted Pyrodeck loads that entry at the next level end, or at the next launch", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pl-test-"));
    const r = await levelsRig(sampleEntries, { launch: false, dir });
    r.end();
    r.mgr.rotationSkipped();
    const statePath = path.join(dir, "playlist-state.json");
    // The state is written in the background; the clock is fake, so wait a bounded number of turns.
    let state: { currentIndex?: number; pending?: { kind?: string } | null } = {};
    for (let turn = 0; turn < 500 && !(state.currentIndex === 1 && state.pending?.kind === "activation"); turn++) {
      await new Promise<void>((res) => realSetImmediate(res));
      state = JSON.parse(await fs.readFile(statePath, "utf-8").catch(() => "{}"));
    }
    expect(state).toMatchObject({ currentIndex: 1, pending: { kind: "activation" }, runningEntryId: null });
    r.mgr.removeAllListeners();

    const reattachedTo = new PlaylistManager(dir);
    await reattachedTo.restoreState();
    const rotated: PlaylistEntry[] = [];
    reattachedTo.on("rotate", (e: PlaylistEntry) => rotated.push(e));
    expect(reattachedTo.reattached(new Date(Date.now() - 3_600_000))).toBe(false);
    expect(reattachedTo.rotationToResume()).toBeNull();
    reattachedTo.onStdoutChunk("Ending level.\n");
    expect(rotated.map((e) => e.label)).toEqual(["Mission B"]);

    const launched = new PlaylistManager(dir);
    await launched.restoreState();
    expect(launched.resumeRotation()).toBe(false);
    expect(launched.consumeInitialSync()?.label).toBe("Mission B");
  });

  it("with a known running entry a skip is unchanged: the position stays on the skipped entry and the next entry end goes past it", async () => {
    const r = await levelsRig(sampleEntries, {
      voting: { enabled: true, preAnnounceSeconds: 60, voteOpenSeconds: 30, optionCount: 3 },
    });
    r.missionOver();
    expect(r.rotated.map((e) => e.label)).toEqual(["Mission B"]);
    r.mgr.rotationSkipped();
    expect(r.mgr.getStatus()).toMatchObject({
      status: "active",
      currentEntry: { label: "Mission B" },
      runningEntry: { label: "Mission A" },
    });

    r.end();
    r.open("a2.d3l");
    expect(r.rotated.map((e) => e.label)).toEqual(["Mission B"]); // a level change inside the entry
    r.mgr.parseAndAnchorFromNetgameinfo(oneMinuteLeft);
    expect(r.mgr.getStatus().voteOptions.map((o) => o.label)).toEqual(["Mission C", "Mission A"]);
    await vi.advanceTimersByTimeAsync(30_000);
    r.missionOver();
    expect(r.rotated.map((e) => e.label)).toEqual(["Mission B", "Mission C"]);
  });
});
