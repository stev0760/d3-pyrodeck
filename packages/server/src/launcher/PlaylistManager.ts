import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { sayToAll } from "../players/playerActions.js";
import { isBotName, parseConsoleLine, splitGluedLine } from "../events/consoleLines.js";
import { humansIn, parsePlayers } from "../parser/parsers/players.js";
import type { PlaylistHostingReport } from "../gamefiles/missionHosting.js";
import type { MissionLevels } from "../gamefiles/Mn3Scanner.js";
import { firstLevelOf, lastLevelOf, levelCountOf } from "./entryLevels.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PlaylistEntry {
  id: string;
  label: string;
  /** MissionName= value (the .mn3 filename, without path) */
  missionName: string;
  /** The entry's first level (SetLevel= at a restart, `$warp` inside the mission). Absent: level 1. */
  startingLevel?: number;
  /**
   * The entry's last level, inclusive: the entry ends when this level ends. Absent: the mission's last level (the
   * entry ends at "Mission over."). One level is startingLevel == endLevel.
   */
  endLevel?: number;
  /** Relative weight for weighted-random mode (default: 1) */
  weight?: number;
}

export type PlaylistMode = "sequential" | "shuffle" | "weighted";

export interface PlaylistVoting {
  enabled: boolean;
  /** How many seconds before a level ends to open voting (default: 120) */
  preAnnounceSeconds: number;
  /** How many seconds to keep voting open after announcement (default: 60) */
  voteOpenSeconds: number;
  /** How many top options to offer (default: 3, max: 9) */
  optionCount: number;
}

export interface Playlist {
  id: string;
  name: string;
  mode: PlaylistMode;
  entries: PlaylistEntry[];
  voting: PlaylistVoting;
  /**
   * Seconds everyone is held in place (DMFC's `$wait on`, frozen with a countdown in chat) between a mission's end
   * and the restart into the next one, so players see the scores and can quit before the server goes. 0 turns it
   * off. Absent in playlists saved before 0.5.6: DEFAULT_HOLD_SECONDS. Skipped when no human is on.
   */
  holdSeconds?: number;
  createdAt: string;
  updatedAt: string;
}

export const DEFAULT_HOLD_SECONDS = 30;
export const MAX_HOLD_SECONDS = 120;

/**
 * Why the entry at currentIndex is not yet the one the server runs: the playlist was activated and has not loaded
 * it ("activation"), the players are held before the restart into it ("hold"), that restart was handed to the
 * launcher and has not come healthy ("restart"), or the entry is in the mission the server runs and the server is
 * being moved to its first level without a restart ("switch").
 */
export type PendingKind = "activation" | "hold" | "restart" | "switch";
const PENDING_KINDS: readonly PendingKind[] = ["activation", "hold", "restart", "switch"];

export interface PlaylistState {
  activePlaylistId: string | null;
  /** The entry the server runs; with `pending`, the entry it runs next. */
  currentIndex: number;
  /** Shuffle mode: the entries still to come in this round, in order. */
  shuffleOrder: number[] | null;
  /** Set while rotation is paused (e.g. a restart never came healthy). */
  paused?: { reason: string; at: number } | null;
  /**
   * Set while the entry at currentIndex is not the server's yet, since `since` (epoch ms; for a restart, when it was
   * handed to the launcher). Lets a restarted Pyrodeck tell what a server it re-attaches to runs (reattached()).
   * Absent in state saved by older versions.
   */
  pending?: { kind: PendingKind; since: number } | null;
  /**
   * The number of the level the server was on in the mission of the entry it runs, when known: a re-attached server
   * goes on from it. Absent in state saved by older versions.
   */
  levelNumber?: number | null;
  /**
   * The id of the entry the server runs. It can differ from the one at currentIndex: a closed vote or a hold called
   * off moves the position ahead of the server. Absent in state saved by older versions: the entry at currentIndex.
   */
  runningEntryId?: string | null;
}

// ---------------------------------------------------------------------------
// Vote tracking
// ---------------------------------------------------------------------------

interface VoteEntry {
  /** Option index (0-based into the offered options array) */
  optionIndex: number;
  /** The actual playlist entry this resolves to */
  playlistEntryId: string;
}

// ---------------------------------------------------------------------------
// Internal state machine states
// ---------------------------------------------------------------------------

// paused: rotation suspended after a failed restart; the operator resumes it.
// holding: the entry is over and everyone is held before the restart into another mission (holdSeconds).
// switching: the next entry is in the same mission; the server is moved to its first level without a restart.
type PlaylistStatus = "inactive" | "active" | "voting" | "holding" | "switching" | "restarting" | "paused";

const PLAYLISTS_FILE = "playlists.json";
const STATE_FILE = "playlist-state.json";

// "Ending level." fires for BOTH mid-mission transitions and mission end.
// Mission end is confirmed by "Mission over." which D3 prints ~1s later;
// if neither "Mission over." nor "Opening level" arrives within this window,
// treat it as a mid-mission transition.
const LEVEL_END_WINDOW_MS = 5_000;

// How long after "Opening level" to wait before re-querying $netgameinfo.
// Level loads take ~1s on the dedicated server; 5s gives slow hosts headroom.
const LEVEL_LOAD_REANCHOR_DELAY_MS = 5_000;

// The hold. After "Mission over." the server loads the mission's first level again and the clients follow it into a
// live level. The server is held (`$wait on`) once that level is up: its "Opening level" line plus
// HOLD_LEVEL_SETTLE_MS, or HOLD_LEVEL_WAIT_MS after the mission end if the line never comes. A client is on the score
// screen and then loading for some time after that (25 s in the first flight), so the countdown and its chat lines
// start when the first human is back in the level, or HOLD_PLAYERS_WAIT_MS after the server was held.
const HOLD_LEVEL_SETTLE_MS = 3_000;
const HOLD_LEVEL_WAIT_MS = 20_000;
const HOLD_PLAYERS_WAIT_MS = 45_000;
// A player who arrives with less than this left gets no repeat of the opening lines: the countdown line is enough.
const HOLD_REPEAT_MIN_S = 8;
// Countdown lines in chat during the hold, in seconds before the restart (the first line opens the hold).
const HOLD_ANNOUNCE_S = [20, 10, 5];
// Who is in the level during the hold, from `$players` (it lists the players in the level, not those still loading):
// CTF prints no join line when a client re-enters a level or reconnects, so its join lines cannot be waited for.
// Polled this often while waiting for a human to be back, and while counting down (for late arrivals).
const HOLD_PLAYERS_POLL_MS = 3_000;
const HOLD_COUNTDOWN_POLL_MS = 5_000;
const PLAYERS_COMMAND = "$players";

// A move to another level of the same mission (switching): the level the server loads after the entry's end opens,
// then, unless it is the next entry's first level, the players are held there (`$wait on`) until every human who was
// on at the entry's end is back in that level, and only then is the server sent on (`$warp n`); they are let go
// (`$wait off`) when the target level opens. The warp ends the level, and a level end while a client is still on the
// score screen or loading makes the server drop that client ("Server changed levels", MultiSendConnectBail): a
// client takes ~25 s to be back. With nobody on, the warp goes HOLD_LEVEL_SETTLE_MS after the level opens. The waits
// give up: no level after SWITCH_LEVEL_WAIT_MS (the warp is sent anyway), not everyone back after
// SWITCH_PLAYERS_WAIT_MS (the warp is sent), no target level after SWITCH_TARGET_WAIT_MS (the players are let go
// and the entry counts as running).
const SWITCH_LEVEL_WAIT_MS = 20_000;
const SWITCH_PLAYERS_WAIT_MS = 45_000;
const SWITCH_TARGET_WAIT_MS = 30_000;

// A human the stock lines missed (a CTF reconnect prints no join line) must still be counted when the entry ends, or
// no hold warns them before the restart. While the roster reads nobody on, a playlist with a hold reads `$players`
// this often on the entry's last level, and only in the last ROSTER_POLL_WINDOW_MS of a timed level.
const ROSTER_POLL_MS = 60_000;
const ROSTER_POLL_WINDOW_MS = 180_000;

// A number typed in chat after the vote closed gets one reply per player and vote, and no more than one reply in this
// time, so a flood of digits cannot flood the chat.
const LATE_VOTE_REPLY_GAP_MS = 5_000;

/** A mission file's name as compared: without a path, case-insensitive. */
function missionKey(missionName: string): string {
  return path.basename(missionName).toLowerCase();
}

/** A level file's name as compared: without a path or ".d3l", case-insensitive ("Opening level" lines keep neither). */
function levelKey(file: string): string {
  return file.replace(/^.*[\\/]/, "").replace(/\.d3l$/i, "").toLowerCase();
}

// ---------------------------------------------------------------------------
// PlaylistManager
// ---------------------------------------------------------------------------

/**
 * Manages server mission playlists.
 *
 * An entry plays its levels (startingLevel to endLevel) and ends when its last level ends, or at "Mission over.".
 * The next entry in another mission file needs a restart (with the hold before it); one in the same mission file is
 * reached with `$warp`, without a restart (switching).
 *
 * Events:
 *   rotate(entry: PlaylistEntry)   — time to stop the server, swap mission, restart
 *   voteAnnounce(options, timeoutMs, stayId) — voting window just opened; announce options to players. stayId: the
 *                                            option that keeps the running entry ("Stay on X"), or null
 *   voteReminder(options, deadlineMs, stayId) — periodic re-announce while voting is open
 *   voteReceived({playerName, option, stay, …}) — a player cast or changed their vote
 *   voteResult(winner, counts, stay)       — voting resolved; winner picked (does NOT imply rotation)
 *   timerUpdate(gameEndAt: number | null)  — epoch ms when current game ends, null if no timer
 *   levelChanged(level: string | null)      — a new level is loading (fires regardless of playlist state)
 *   serverInfoRaw(raw: string)              — raw $netgameinfo output from a server-side query (for client broadcast)
 *   statusChanged()                         — paused, resumed, a hold began or ended, or new download results
 *                                             (for a playlist_status broadcast)
 */
export class PlaylistManager extends EventEmitter {
  private configDir: string;

  /** Called to send a D3 console command (set by the server instance on telnet ready) */
  sendCommandFn: ((cmd: string) => Promise<string>) | null = null;

  /**
   * A mission's levels (its .msn's LEVEL / MINE lines), or null when it cannot be read. Set by the server instance,
   * which knows the game directory. Without it, or for a mission it cannot read, the level number is counted from
   * the entry's first level, and an entry without an endLevel ends at "Mission over.".
   */
  missionLevelsFn: ((missionName: string) => Promise<MissionLevels | null>) | null = null;

  /** Humans a `$players` reply listed (the hold's poll, the roster poll): the server instance's roster counts them. */
  humansSeenFn: ((names: string[]) => void) | null = null;

  private status: PlaylistStatus = "inactive";
  private activePlaylist: Playlist | null = null;
  private currentIndex = 0;
  private shuffleOrder: number[] | null = null;

  /**
   * True after activate() until the playlist's current entry has been applied
   * to a server (either via pre-launch config write or first rotation).
   * Meanwhile the first "Ending level." loads that entry instead of skipping it
   * (entryEndsHere), and a vote offers it first (buildVoteOptions).
   */
  private needsInitialSync = false;

  /**
   * When the entry at currentIndex stopped being the one the server runs (epoch ms): set on activation, at a
   * rotation's hold and again when its restart is handed to the launcher. Saved with the state's `pending`.
   */
  private pendingSince: number | null = null;

  /**
   * A hold or restart the last Pyrodeck run saved as under way (PlaylistState.pending), until the re-attached
   * server's console settles it (reattached()), a launch loads the entry (consumeInitialSync()), or, with no server
   * left to re-attach to, the restart into the entry is made at startup (resumeRotation()).
   */
  private restoredRotation: "hold" | "restart" | "switch" | null = null;

  /** The state writes in order: each waits for the one before, so the last change is the one left on disk. */
  private stateWrites: Promise<void> = Promise.resolve();

  /**
   * The last time the active playlist's missions were pointed at the mission host (routes/mission-host.ts,
   * hostPlaylistDownloads), for the status. Cleared on activation and deactivation; not saved.
   */
  private downloads: PlaylistHostingReport | null = null;

  /** Why rotation is paused, and since when (epoch ms). Null unless status is "paused". */
  private pausedReason: string | null = null;
  private pausedAt: number | null = null;

  // Timer tracking
  private gameEndAt: number | null = null; // epoch ms
  // Last-known full time limit (seconds) and kill goal, cached from the most
  // recent $netgameinfo. Used to re-anchor the timer on a mid-mission level
  // change WITHOUT re-querying — each $netgameinfo permanently leaks a
  // fixed-size engine text buffer on dedicated servers and crashes them after
  // ~30 calls, so we query at most once per activation/rotation and derive the
  // rest. Null until the first query.
  private cachedTimeLimitSec: number | null = null;
  private cachedKillGoal = 0;
  // Set when a fresh mission is loading (activation/rotation) so the next
  // "Opening level" re-queries $netgameinfo instead of deriving from a stale
  // cache. Mid-mission level transitions leave this false and derive locally.
  private requeryOnNextLevel = false;

  // Vote tracking
  private voteOptions: PlaylistEntry[] = [];
  /** The option that keeps the running entry ("Stay on X"), or null. */
  private voteStayId: string | null = null;
  private votes: Map<string, VoteEntry> = new Map(); // playerName → vote
  private voteDeadline: number | null = null;
  private voteTimer: ReturnType<typeof setTimeout> | null = null;
  private preAnnounceTimer: ReturnType<typeof setTimeout> | null = null;
  private voteReminderInterval: ReturnType<typeof setInterval> | null = null;
  /**
   * Winner selected by a vote that closed BEFORE the level ended. We hold this
   * until "Ending level." fires so the rotation doesn't cut the level short.
   * Cleared on rotate, activate/deactivate, and when a new vote opens.
   * A vote thrown away without a rotation (dropClosedVote: a level change
   * inside the entry, a server process stopped or started) puts the position
   * back to indexBeforeVote, where the vote found it.
   */
  private pendingWinner: PlaylistEntry | null = null;
  private indexBeforeVote: number | null = null;

  // The hold (see Playlist.holdSeconds). holdEntry is the mission the hold ends in; holdEndsAt is set once the
  // countdown runs (null while waiting for the loop-back level, then for a human to be back in it:
  // holdAwaitingPlayers). waitSent: `$wait on` went to this server, so a hold or a rotation that is called off owes
  // it a `$wait off`.
  private holdEntry: PlaylistEntry | null = null;
  private holdSecondsLeft = 0;
  private holdEndsAt: number | null = null;
  private holdAwaitingLevel = false;
  private holdAwaitingPlayers = false;
  private holdTimers: ReturnType<typeof setTimeout>[] = [];
  private waitSent = false;
  /** The hold's `$players` poll (one timer at a time). */
  private holdPollTimer: ReturnType<typeof setTimeout> | null = null;
  /** Humans seen back in the level during the hold (join lines, `$players`), by lower-case name. */
  private holdSeen = new Set<string>();
  /** The hold's opening line: "Mission over." when the mission ended, "Level over." when only the entry did. */
  private holdAfterMissionEnd = true;

  /**
   * Humans on the server: a count, or null when not known. Set by the launcher (the supervisor's roster). With no
   * function set, nobody is assumed on and no hold runs.
   */
  humansFn: (() => number | null) | null = null;

  /** How often to re-announce the vote options in chat while voting is open. */
  private static readonly VOTE_REMINDER_INTERVAL_MS = 10_000;

  // Countdown announces (fire regardless of playlist state)
  private announceTimers: ReturnType<typeof setTimeout>[] = [];
  private static readonly ANNOUNCE_THRESHOLDS_S = [300, 120, 60, 30, 10];

  // Level transition tracking
  private levelEndWindowTimer: ReturnType<typeof setTimeout> | null = null;
  private reanchorTimer: ReturnType<typeof setTimeout> | null = null;
  // The level file currently loaded (e.g. "TheCore"), parsed from D3's
  // "Opening level 'x.d3l'" stdout. This is server state, not playlist state,
  // but it's tracked here because this is the stdout line parser. Null until
  // the first level loads, or in Connect mode (no stdout to observe).
  private currentLevel: string | null = null;

  // Stdout line buffering
  private stdoutLineBuffer = "";

  /**
   * The entry the server runs (its id, and the mission file it was started with), or null when not known: activated
   * mid-game until the first rotation. Set when an entry is loaded (launch, healthy restart, switch done).
   */
  private running: { id: string; missionName: string } | null = null;

  /** The number of the level the server is on, in the running entry's mission; null when not known. */
  private levelNumber: number | null = null;
  /**
   * What the next "Opening level" is, when known without the level list: the entry's first level after a launch, 1
   * after "Mission over.", the target of our own `$warp`. Otherwise the level after the current one.
   */
  private expectedLevel: number | null = null;
  /** Mission level lists by mission (missionKey), and the lookups under way. */
  private levelCache = new Map<string, MissionLevels | null>();
  private levelLookups = new Map<string, Promise<void>>();

  // The switch to another level of the running mission (see SWITCH_LEVEL_WAIT_MS). switchPhase: "level" while waiting
  // for the level the server loads next, "warp" until the warp is sent, "target" until the target level opens.
  private switchEntry: PlaylistEntry | null = null;
  private switchTarget = 1;
  private switchPhase: "level" | "warp" | "target" | null = null;
  private switchTimers: ReturnType<typeof setTimeout>[] = [];
  // Humans on at the entry's end, and those `$players` has listed back in the level since (lower-case names).
  private switchHumansExpected = 0;
  private switchSeen = new Set<string>();
  private switchPollTimer: ReturnType<typeof setTimeout> | null = null;

  /** The poll of `$players` while the roster reads nobody on (ROSTER_POLL_MS); runs while a playlist is active. */
  private rosterTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * The result of the last vote, until the entry it chose runs: a number typed in chat after the vote closed is
   * answered with it, once per player (lateVoteReplied) and at most every LATE_VOTE_REPLY_GAP_MS.
   */
  private closedVote: PlaylistEntry | null = null;
  private lateVoteReplied = new Set<string>();
  private lateVoteReplyAt = 0;

  /** Where this server's playlist state is saved. */
  private readonly statePath: string;

  /**
   * One server's playlist. The playlists themselves (playlists.json in
   * `configDir`) are shared by every server; the active one, its position and
   * a pause are this server's, saved at `options.statePath` (default
   * `<configDir>/playlist-state.json`, the one file a single-server Pyrodeck
   * kept).
   */
  constructor(configDir: string, options: { statePath?: string } = {}) {
    super();
    this.configDir = configDir;
    this.statePath = options.statePath ?? path.join(configDir, STATE_FILE);
  }

  // ---------------------------------------------------------------------------
  // CRUD
  // ---------------------------------------------------------------------------

  private get playlistsPath(): string {
    return path.join(this.configDir, PLAYLISTS_FILE);
  }

  private async loadPlaylists(): Promise<Playlist[]> {
    try {
      const raw = await fs.readFile(this.playlistsPath, "utf-8");
      return JSON.parse(raw) as Playlist[];
    } catch {
      return [];
    }
  }

  private async savePlaylists(playlists: Playlist[]): Promise<void> {
    await fs.mkdir(this.configDir, { recursive: true });
    await fs.writeFile(this.playlistsPath, JSON.stringify(playlists, null, 2));
  }

  async list(): Promise<Playlist[]> {
    return this.loadPlaylists();
  }

  async read(id: string): Promise<Playlist> {
    const playlists = await this.loadPlaylists();
    const pl = playlists.find((p) => p.id === id);
    if (!pl) throw new Error(`Playlist not found: ${id}`);
    return pl;
  }

  async create(
    name: string,
    mode: PlaylistMode = "sequential",
    entries: Omit<PlaylistEntry, "id">[] = [],
  ): Promise<Playlist> {
    const playlists = await this.loadPlaylists();
    const now = new Date().toISOString();
    const playlist: Playlist = {
      id: crypto.randomUUID(),
      name,
      mode,
      entries: entries.map((e) => ({ ...e, id: crypto.randomUUID() })),
      voting: {
        enabled: false,
        preAnnounceSeconds: 120,
        voteOpenSeconds: 60,
        optionCount: 3,
      },
      holdSeconds: DEFAULT_HOLD_SECONDS,
      createdAt: now,
      updatedAt: now,
    };
    playlists.push(playlist);
    await this.savePlaylists(playlists);
    return playlist;
  }

  async update(
    id: string,
    updates: Partial<Omit<Playlist, "id" | "createdAt">>,
  ): Promise<Playlist> {
    const playlists = await this.loadPlaylists();
    const idx = playlists.findIndex((p) => p.id === id);
    if (idx === -1) throw new Error(`Playlist not found: ${id}`);
    playlists[idx] = {
      ...playlists[idx],
      ...updates,
      id: playlists[idx].id,
      createdAt: playlists[idx].createdAt,
      updatedAt: new Date().toISOString(),
    };
    await this.savePlaylists(playlists);
    // If this is the active playlist, refresh our in-memory copy
    if (this.activePlaylist?.id === id) {
      this.activePlaylist = playlists[idx];
      this.lookUpAllLevels();
    }
    return playlists[idx];
  }

  async delete(id: string): Promise<void> {
    if (this.activePlaylist?.id === id) {
      this.deactivate();
    }
    const playlists = await this.loadPlaylists();
    const filtered = playlists.filter((p) => p.id !== id);
    if (filtered.length === playlists.length) throw new Error(`Playlist not found: ${id}`);
    await this.savePlaylists(filtered);
  }

  /** Another server's manager saved a playlist: refresh the copy when it is this one's active playlist. */
  playlistSaved(playlist: Playlist): void {
    if (this.activePlaylist?.id !== playlist.id) return;
    this.activePlaylist = playlist;
    this.lookUpAllLevels();
  }

  /** Another server's manager deleted a playlist: deactivate it here when it is the active one. */
  playlistDeleted(id: string): void {
    if (this.activePlaylist?.id === id) this.deactivate();
  }

  // ---------------------------------------------------------------------------
  // Activation / deactivation
  // ---------------------------------------------------------------------------

  /**
   * Activate a playlist. The next time the current level ends, the manager
   * will rotate to the first entry and trigger a server restart, whether or
   * not the mission ends there. A vote before that offers the first entry
   * first, so it is the one loaded when nobody votes.
   *
   * Does NOT restart the server immediately — the current level plays out.
   * If the server is not running when activating, the next launch writes the
   * first entry into its config (consumeInitialSync()).
   */
  async activate(id: string): Promise<void> {
    const playlist = await this.read(id);
    if (playlist.entries.length === 0) {
      throw new Error("Cannot activate playlist with no entries");
    }

    // A hold or a switch of an earlier activation lets the players go first.
    this.endHold(true);
    this.endSwitch(true);
    this.activePlaylist = playlist;
    this.currentIndex = 0;
    this.status = "active";
    this.shuffleOrder = null;
    this.needsInitialSync = true;
    this.pendingSince = Date.now();
    this.restoredRotation = null;
    this.pendingWinner = null;
    this.indexBeforeVote = null;
    this.closedVote = null;
    this.pausedReason = null;
    this.pausedAt = null;
    this.downloads = null;
    // The server runs whatever it was launched with until the first entry is loaded.
    this.running = null;
    this.levelCache.clear();
    this.lookUpAllLevels();

    if (playlist.mode === "shuffle") {
      this.buildShuffleOrder();
    }

    // Cancel any pending timers from a previous activation
    this.clearTimers();
    this.scheduleRosterPoll();

    // Query current game state once to anchor the timer (if server is running)
    // and cache the time limit for subsequent local re-anchoring.
    if (this.sendCommandFn) {
      this.anchorTimer().catch(() => {});
    }

    await this.saveState();
    this.emitTimerUpdate();
  }

  deactivate(): void {
    this.endHold(true);
    this.endSwitch(true);
    this.activePlaylist = null;
    this.downloads = null;
    this.status = "inactive";
    this.needsInitialSync = false;
    this.pendingSince = null;
    this.restoredRotation = null;
    this.pendingWinner = null;
    this.indexBeforeVote = null;
    this.closedVote = null;
    this.running = null;
    this.pausedReason = null;
    this.pausedAt = null;
    this.clearTimers();
    this.stopRosterPoll();
    this.gameEndAt = null;
    this.emitTimerUpdate();
    this.saveState().catch(() => {});
  }

  isActive(): boolean {
    return this.status !== "inactive";
  }

  /** The active playlist (the saved copy, refreshed by update()), or null. */
  getActivePlaylist(): Playlist | null {
    return this.activePlaylist;
  }

  /**
   * Keep the result of hosting the active playlist's missions for the status, or clear it (null). A report for a
   * playlist that is no longer the active one is dropped.
   */
  setDownloads(report: PlaylistHostingReport | null): void {
    if (report ? report.playlistId !== this.activePlaylist?.id : !this.downloads) return;
    this.downloads = report;
    this.emit("statusChanged");
  }

  /**
   * Called by the launcher after the server has successfully restarted post-rotation
   * and telnet is reconnected. Transitions status from "restarting" back to "active"
   * so the next "Ending level." signal isn't dropped.
   */
  markRotationComplete(): void {
    // A hold or a switch still owes its `$wait off` (a console login again mid-way changes nothing for it).
    if (this.status !== "holding" && this.status !== "switching") this.waitSent = false;
    if (this.status === "restarting") {
      this.status = "active";
      this.setRunning(this.activePlaylist?.entries[this.currentIndex] ?? null);
      this.closedVote = null;
      this.saveState().catch(() => {}); // the server runs the entry now
      this.emitTimerUpdate();
    }
  }

  /**
   * Suspend rotation: no level end rotates and no vote opens until resume().
   * Used when a restarted server never came healthy, so the playlist doesn't
   * keep cycling behind a dead or broken server. The reason is kept for the UI
   * and survives a Pyrodeck restart.
   */
  pause(reason: string): void {
    if (!this.activePlaylist) return;
    this.endHold(true);
    this.endSwitch(true);
    this.status = "paused";
    this.restoredRotation = null;
    this.pausedReason = reason;
    this.pausedAt = Date.now();
    this.pendingWinner = null;
    this.indexBeforeVote = null;
    this.clearTimers();
    this.gameEndAt = null;
    this.emitTimerUpdate();
    this.saveState().catch(() => {});
    this.emit("statusChanged");
  }

  /** Resume a paused playlist: the next mission end rotates again. False if not paused. */
  resume(): boolean {
    if (this.status !== "paused" || !this.activePlaylist) return false;
    this.status = "active";
    this.pausedReason = null;
    this.pausedAt = null;
    this.saveState().catch(() => {});
    this.emit("statusChanged");
    return true;
  }

  getStatus(): {
    status: PlaylistStatus;
    activePlaylistId: string | null;
    currentIndex: number;
    currentEntry: PlaylistEntry | null;
    currentLevel: string | null;
    gameEndAt: number | null;
    voteOptions: PlaylistEntry[];
    voteDeadline: number | null;
    pausedReason: string | null;
    pausedAt: number | null;
    holdEntry: PlaylistEntry | null;
    holdEndsAt: number | null;
    /** The entry the server runs, when known (currentEntry is the next one while a rotation is under way). */
    runningEntry: PlaylistEntry | null;
    /** While switching: the entry the server is being moved to, in the mission it runs. */
    switchEntry: PlaylistEntry | null;
    /** The level number the server is on, in the running entry's mission; null when not known. */
    levelNumber: number | null;
    /** The vote option that keeps the running entry ("Stay on X"), or null. */
    voteStayId: string | null;
    downloads: PlaylistHostingReport | null;
  } {
    return {
      status: this.status,
      activePlaylistId: this.activePlaylist?.id ?? null,
      currentIndex: this.currentIndex,
      currentEntry: this.currentEntryOrNull(),
      currentLevel: this.currentLevel,
      gameEndAt: this.gameEndAt,
      voteOptions: this.voteOptions,
      voteDeadline: this.voteDeadline,
      pausedReason: this.pausedReason,
      pausedAt: this.pausedAt,
      holdEntry: this.holdEntry,
      holdEndsAt: this.holdEndsAt,
      runningEntry: this.runningEntry(),
      switchEntry: this.switchEntry,
      levelNumber: this.levelNumber,
      voteStayId: this.voteStayId,
      downloads: this.downloads,
    };
  }

  /** The level file currently loaded, or null. See {@link currentLevel}. */
  getCurrentLevel(): string | null {
    return this.currentLevel;
  }

  /** Forget the loaded level and the old process's game clock (call when the server process stops). */
  clearCurrentLevel(): void {
    this.currentLevel = null;
    this.levelNumber = null;
    this.processChanged();
  }

  /**
   * A server process was spawned (not re-attached). It runs the entry whose mission its config names: a rotation's
   * (restarting, or paused after its restart failed), else the running one (a relaunch, a start by hand). Its first
   * level is that entry's first.
   */
  serverStarting(): void {
    this.currentLevel = null;
    this.levelNumber = null;
    // A line the old process left unfinished ("Ending level." has no newline) must not join the new one's first.
    this.stdoutLineBuffer = "";
    this.processChanged();
    const entry = this.launchEntry();
    if (!entry) {
      this.expectedLevel = null;
      return;
    }
    if (!this.needsInitialSync) this.setRunning(entry);
    this.expectedLevel = firstLevelOf(entry, this.levelCountFor(entry.missionName));
  }

  /**
   * The entry a server process spawned now is taken to run from its first level (serverStarting()), for the launcher
   * to write into the config before a launch that is not a rotation's: a `$warp` into another entry of the same
   * mission leaves the config at the earlier entry's level. Null with no playlist, and while an activation is pending:
   * the server then runs the mission its config names until consumeInitialSync() or a level end loads the entry.
   */
  entryForLaunch(): PlaylistEntry | null {
    return this.needsInitialSync ? null : this.launchEntry();
  }

  /** A rotation's entry (restarting, or paused after its restart failed), else the running one. */
  private launchEntry(): PlaylistEntry | null {
    const entries = this.activePlaylist?.entries;
    const rotated = this.status === "restarting" || this.status === "paused";
    return (rotated ? entries?.[this.currentIndex] : (this.runningEntry() ?? entries?.[this.currentIndex])) ?? null;
  }

  /**
   * A server process stopped, or a new one is starting: what ran on the old process's game clock is void. That is the
   * vote (scheduled, open, or closed and waiting for the level end, whose move of the position is undone), the "Game
   * ending" lines, a level end not yet told apart, the re-anchor and the game end. The new process's first level
   * queries `$netgameinfo` again: a new process has a new text buffer (see cachedTimeLimitSec). The position, the
   * running entry, a pending activation and a rotation under way (its restart, a hold, a switch) are kept.
   */
  private processChanged(): void {
    this.clearAnnounceTimers();
    this.cancelLevelEndWindow();
    if (this.reanchorTimer) {
      clearTimeout(this.reanchorTimer);
      this.reanchorTimer = null;
    }
    this.requeryOnNextLevel = true;
    // A rotation under way has no vote left; its winner stays for the late-vote reply (onLateVote).
    if (this.status === "active" || this.status === "voting") {
      this.clearVoteTimers();
      this.dropClosedVote();
    }
    if (this.gameEndAt !== null) {
      this.gameEndAt = null;
      this.emitTimerUpdate();
    }
  }

  // ---------------------------------------------------------------------------
  // Stdout line feeding
  // ---------------------------------------------------------------------------

  /**
   * Feed a raw stdout chunk from ProcessManager.
   * Buffers partial lines and processes complete ones.
   */
  onStdoutChunk(chunk: string): void {
    this.stdoutLineBuffer += chunk;
    const lines = this.stdoutLineBuffer.split("\n");
    // Keep the incomplete last fragment in the buffer
    this.stdoutLineBuffer = lines.pop() ?? "";
    // A re-attached server's lines come from its console, which runs the engine's messages together on one line
    // ("Ending level.Opening level 'X.d3l'..."): take them one at a time.
    for (const line of lines) {
      for (const message of splitGluedLine(line)) this.onStdoutLine(message);
    }
  }

  private onStdoutLine(line: string): void {
    const trimmed = line.trim();

    if (this.status === "holding") this.watchForHumanJoin(trimmed);

    // Chat lines start with "*Name says:" — handle them first so player chat
    // can never trigger the level-control markers below (e.g. someone typing
    // "Mission over." in chat must not restart the server).
    if (trimmed.startsWith("*")) {
      this.onChatLine(trimmed);
      return;
    }

    // Mission complete ("Mission over.  Looping back to first level...") —
    // confirms the "Ending level." that preceded it was a mission end.
    if (trimmed.includes("Mission over.")) {
      this.cancelLevelEndWindow();
      this.expectedLevel = 1; // the server loops back to the mission's first level
      this.onMissionEnd();
      return;
    }

    // D3 prints "Ending level." WITHOUT a trailing newline, so the next log
    // line is concatenated onto it — match with includes(), never equality.
    // It fires for both mid-mission transitions and mission end; we don't
    // know which until "Mission over." does (or doesn't) follow. The end of
    // the running entry's last level ends the entry here, whichever it is.
    if (trimmed.includes("Ending level.")) {
      if (this.status === "switching") return; // our own `$warp`
      if (this.entryEndsHere()) {
        this.cancelLevelEndWindow();
        this.onEntryEnd(this.onMissionLastLevel());
        return;
      }
      this.openLevelEndWindow();
      return;
    }

    // New level loading. If the level-end window is still open, no
    // "Mission over." arrived — this was a mid-mission transition.
    if (trimmed.includes("Opening level ")) {
      if (this.levelEndWindowTimer) {
        this.cancelLevelEndWindow();
        this.onLevelEnd();
      }
      // "Opening level 'TheCore.d3l'..." — capture the level file, sans .d3l.
      const m = trimmed.match(/Opening level '([^']+)'/);
      const level = m ? m[1].replace(/\.d3l$/i, "") : null;
      this.onLevelLoading(level);
      return;
    }
  }

  /** Handle a "*PlayerName says: message" chat line (vote detection). */
  private onChatLine(trimmed: string): void {
    const voteMatch = trimmed.match(/^\*(.+?) says: (\d)$/);
    if (!voteMatch) return;
    const [, playerName, digit] = voteMatch;
    if (this.status !== "voting") {
      this.onLateVote(playerName);
      return;
    }
    const optionIndex = parseInt(digit, 10) - 1; // "1" → index 0
    if (optionIndex >= 0 && optionIndex < this.voteOptions.length) {
      const previous = this.votes.get(playerName);
      this.votes.set(playerName, {
        optionIndex,
        playlistEntryId: this.voteOptions[optionIndex].id,
      });
      // Notify listeners so they can acknowledge in-chat. Emit only if
      // this is a new vote OR the player changed their pick — suppress
      // duplicate digits to avoid chat spam from repeated votes.
      if (!previous || previous.optionIndex !== optionIndex) {
        this.emit("voteReceived", {
          playerName,
          option: this.voteOptions[optionIndex],
          optionIndex,
          changed: !!previous,
          voterCount: this.votes.size,
          stay: this.voteOptions[optionIndex].id === this.voteStayId,
        });
      }
    }
  }

  /** A vote typed after the vote closed: say what won, once per player and vote, and not too often. */
  private onLateVote(playerName: string): void {
    const winner = this.closedVote;
    if (!winner || !this.activePlaylist || this.status === "restarting" || this.status === "paused") return;
    const key = playerName.toLowerCase();
    const now = Date.now();
    if (this.lateVoteReplied.has(key) || now - this.lateVoteReplyAt < LATE_VOTE_REPLY_GAP_MS) return;
    this.lateVoteReplied.add(key);
    this.lateVoteReplyAt = now;
    this.sendCommandFn?.(sayToAll(`Vote closed: next is ${winner.label}.`)).catch(() => {});
  }

  // ---------------------------------------------------------------------------
  // Timer anchoring
  // ---------------------------------------------------------------------------

  /**
   * Query $netgameinfo once and anchor the game end timer. Called on activation
   * and on mission rotation only — NEVER on a timer. $netgameinfo permanently
   * leaks a fixed-size engine text buffer on dedicated servers (it's never
   * flushed without rendering), so repeated polling crashes the server after
   * ~30 calls. Mid-mission level changes re-anchor from the cached limit
   * instead (see onLevelLoading). Runs without an active playlist too —
   * countdown announces are scheduled regardless.
   */
  async anchorTimer(): Promise<void> {
    if (!this.sendCommandFn) return;

    try {
      const raw = await this.sendCommandFn("$netgameinfo");
      // Push the fresh static config to connected web clients so they don't
      // have to poll $netgameinfo themselves.
      this.emit("serverInfoRaw", raw);
      this.parseAndAnchorFromNetgameinfo(raw);
    } catch {
      // Non-fatal — the next level load or rotation will retry.
    }
  }

  /**
   * Parse $netgameinfo output and update the gameEndAt timestamp.
   * Schedules end-of-game countdown announces unconditionally (no active playlist needed).
   * Also gates voting: only enabled when timeLimit > 0 and killGoal == 0.
   */
  parseAndAnchorFromNetgameinfo(raw: string): void {
    const lines = raw.split("\n").map((l) => l.trim());
    const get = (prefix: string): string | undefined =>
      lines.find((l) => l.startsWith(prefix))?.slice(prefix.length).trim();

    const timeLeftStr = get("Time Left:");
    const timeLimitStr = get("Time Limit:");
    const goalStr = get("Goal:");

    const timeLimit = this.parseTimeLimit(timeLimitStr);
    const killGoal = goalStr && goalStr !== "None"
      ? (parseInt(goalStr.match(/^(\d+)/)?.[1] ?? "0", 10) || 0)
      : 0;

    const hasTimeLimit = !!(timeLeftStr && timeLimit > 0);
    const secondsLeft = hasTimeLimit ? this.parseTimeLeft(timeLeftStr!) : 0;

    // Cache the FULL limit (minutes → seconds) and goal so a mid-mission level
    // change can re-anchor without re-querying $netgameinfo.
    this.cachedTimeLimitSec = timeLimit > 0 ? timeLimit * 60 : null;
    this.cachedKillGoal = killGoal;

    this.applyTimerAnchor(secondsLeft, killGoal);
  }

  /**
   * Anchor the game-end timer and (re)schedule announces/voting from a known
   * seconds-left value. Shared by the $netgameinfo path (real "Time Left") and
   * the level-load path (cached full limit). Announces fire regardless of
   * playlist state; gameEndAt and voting only with an active playlist.
   */
  private applyTimerAnchor(secondsLeft: number, killGoal: number): void {
    // The "Game ending" lines and the vote belong to the end of the entry: its last level only.
    const lastLevel = this.onEntryLastLevel();
    if (secondsLeft > 0 && lastLevel) {
      this.scheduleAnnounces(secondsLeft);
    } else {
      this.clearAnnounceTimers();
    }

    if (!this.activePlaylist) return;

    if (secondsLeft > 0) {
      this.gameEndAt = Date.now() + secondsLeft * 1000;
      // Schedule voting pre-announce if voting enabled and game has a time limit but no kill goal
      if (this.activePlaylist.voting.enabled && killGoal === 0 && this.status === "active" && lastLevel) {
        this.scheduleVoting(secondsLeft);
      }
    } else {
      // No time limit — no timer, no voting
      this.gameEndAt = null;
      this.clearVoteTimers();
    }

    this.emitTimerUpdate();
  }

  /** Update timer anchor when admin changes time limit via $settimelimit */
  onTimelimitChanged(newLimitMinutes: number, timeLeftSeconds?: number): void {
    if (!this.activePlaylist) return;

    if (newLimitMinutes <= 0) {
      this.gameEndAt = null;
      this.clearVoteTimers();
    } else {
      const seconds = timeLeftSeconds ?? newLimitMinutes * 60;
      this.gameEndAt = Date.now() + seconds * 1000;

      if (this.activePlaylist.voting.enabled && this.status === "active" && this.onEntryLastLevel()) {
        this.scheduleVoting(seconds);
      }
    }
    this.emitTimerUpdate();
  }

  // ---------------------------------------------------------------------------
  // Level end handler
  // ---------------------------------------------------------------------------

  /**
   * "Ending level." was seen. Wait briefly to learn whether it's a mission
   * end ("Mission over." follows) or a mid-mission transition ("Opening
   * level" follows, or nothing). The timer is the fallback if neither
   * marker shows up.
   */
  private openLevelEndWindow(): void {
    this.cancelLevelEndWindow();
    this.levelEndWindowTimer = setTimeout(() => {
      this.levelEndWindowTimer = null;
      this.onLevelEnd();
    }, LEVEL_END_WINDOW_MS);
  }

  private cancelLevelEndWindow(): void {
    if (this.levelEndWindowTimer) {
      clearTimeout(this.levelEndWindowTimer);
      this.levelEndWindowTimer = null;
    }
  }

  /**
   * A new level is loading ("Opening level 'x.d3l'..."). The previous game's
   * timer is gone — clear the stale anchor immediately and re-query
   * $netgameinfo once the level is up. Fires regardless of playlist state so
   * countdown announces and UI timers reset on $warp/$endlevel too.
   *
   * @param level the loaded level name (".d3l" stripped), or null if unparsed
   */
  private onLevelLoading(level: string | null): void {
    if (level) this.currentLevel = level;
    this.noteLevelNumber(level);
    this.emit("levelChanged", this.currentLevel);
    this.clearAnnounceTimers();
    if (this.gameEndAt !== null) {
      this.gameEndAt = null;
      this.emitTimerUpdate();
    }
    // The loop-back level of a held mission: no timer, announces or vote for a level the restart throws away, and
    // the re-query stays owed to the next mission's first level.
    if (this.status === "holding") {
      this.onHoldLevelLoading();
      return;
    }
    // A level the switch moves on from: nothing to time either.
    if (this.status === "switching" && !this.onSwitchLevelLoading()) return;
    // No timer to maintain without an active playlist — clients derive their
    // own countdown locally, so we don't query $netgameinfo here.
    if (!this.activePlaylist) return;
    this.saveLevelNumber();

    // A fresh mission (activation/rotation) may have a different time limit or
    // goal, so re-query $netgameinfo ONCE to refresh the cache. Mid-mission
    // level transitions keep the same config — re-anchor from the cache with
    // no query, which is what keeps long multi-level sessions under the
    // engine's ~30-call buffer budget.
    const requery = this.requeryOnNextLevel || this.cachedTimeLimitSec === null;
    this.requeryOnNextLevel = false;

    if (this.reanchorTimer) clearTimeout(this.reanchorTimer);
    this.reanchorTimer = setTimeout(() => {
      this.reanchorTimer = null;
      if (requery) {
        this.anchorTimer().catch(() => {});
      } else {
        this.applyTimerAnchor(this.cachedTimeLimitSec ?? 0, this.cachedKillGoal);
      }
    }, LEVEL_LOAD_REANCHOR_DELAY_MS);
  }

  /**
   * Mid-mission level transition ("Ending level." without "Mission over.") that
   * does not end the running entry. D3 is advancing to the next level within
   * the same mission — do NOT rotate. Clear any stale vote/pendingWinner state
   * so the next level gets a fresh window, and leave the position where the
   * vote found it.
   */
  private onLevelEnd(): void {
    this.clearAnnounceTimers();
    if (!this.activePlaylist || this.status !== "active" && this.status !== "voting") return;

    this.dropClosedVote();
    this.clearVoteTimers();
  }

  /** Throw away a closed vote that has not rotated: its winner, its late-vote reply, and its move of the position. */
  private dropClosedVote(): void {
    if (this.pendingWinner && this.indexBeforeVote !== null) this.currentIndex = this.indexBeforeVote;
    this.indexBeforeVote = null;
    this.pendingWinner = null;
    this.closedVote = null;
  }

  /** Mission complete ("Mission over.  Looping back to first level..."): the running entry is over. */
  private onMissionEnd(): void {
    this.onEntryEnd(true);
  }

  /**
   * The running entry is over: its last level ended, or the mission did (`missionOver`, for the hold's wording).
   * Rotate to the next entry, the vote's winner if there was a vote.
   */
  private onEntryEnd(missionOver: boolean): void {
    this.clearAnnounceTimers();
    if (!this.activePlaylist || this.status !== "active" && this.status !== "voting") return;
    this.holdAfterMissionEnd = missionOver;

    // Voting still open when the entry ended: tally and rotate together.
    if (this.status === "voting" && this.voteOptions.length > 0) {
      this.tallyVotes(true);
      return;
    }

    // Vote already closed before the entry ended: rotate to the winner now.
    if (this.pendingWinner) {
      const winner = this.pendingWinner;
      this.pendingWinner = null;
      this.triggerRotate(winner);
      return;
    }

    this.triggerRotate();
  }

  /**
   * Move on to the next entry (`entry`, else the playlist's next): in the mission the server runs, by a switch to its
   * first level; in another mission, by a restart, after the hold when a human may be on.
   */
  private triggerRotate(entry?: PlaylistEntry): void {
    if (!this.activePlaylist || this.status !== "active" && this.status !== "voting") return;

    this.status = "restarting";
    this.clearTimers();
    this.indexBeforeVote = null; // a vote's move of the position stands: it led here

    let next: PlaylistEntry;
    if (entry) {
      next = entry;
    } else if (this.needsInitialSync) {
      // First rotation after activate-while-running: load entry[0] instead of
      // advancing past it. (After a Pyrodeck restart: the entry saved as not
      // loaded yet.)
      next = this.activePlaylist.entries[this.currentIndex];
    } else {
      next = this.advanceAndGetEntry();
    }
    const idx = this.activePlaylist.entries.findIndex((e) => e.id === next.id);
    if (idx !== -1) this.currentIndex = idx;
    // Activated mid-game, the mission the server runs is not known: only a restart is sure to load the entry.
    const running = this.needsInitialSync ? null : this.running;
    this.needsInitialSync = false;
    this.restoredRotation = null;
    this.pendingSince = Date.now();

    if (running && missionKey(running.missionName) === missionKey(next.missionName)) {
      this.startSwitch(next);
      return;
    }

    const hold = this.holdSecondsOf(this.activePlaylist);
    if (hold > 0 && this.humansOn()) {
      this.startHold(next, hold);
      return;
    }
    this.rotateTo(next);
  }

  /**
   * Hand the rotation to the launcher (stop, swap the mission, restart). The new position is saved first, marked as
   * a restart since now: a server started after this runs the entry (reattached()).
   */
  private rotateTo(next: PlaylistEntry): void {
    this.status = "restarting";
    this.pendingSince = Date.now();
    this.saveState().catch(() => {});
    // The next mission may change time limit/goal — refresh the cache once when
    // its first level opens.
    this.requeryOnNextLevel = true;
    this.emit("rotate", next);
  }

  // ---------------------------------------------------------------------------
  // Levels: the level number, the running entry's range
  // ---------------------------------------------------------------------------

  /** The entry the server runs, as the active playlist has it now; null when not known. */
  private runningEntry(): PlaylistEntry | null {
    if (!this.activePlaylist || !this.running) return null;
    return this.activePlaylist.entries.find((e) => e.id === this.running!.id) ?? null;
  }

  private setRunning(entry: PlaylistEntry | null): void {
    this.running = entry ? { id: entry.id, missionName: entry.missionName } : null;
  }

  /** Look up the level lists of the active playlist's missions (cached; see missionLevelsFn). */
  private lookUpAllLevels(): void {
    for (const e of this.activePlaylist?.entries ?? []) this.lookUpLevels(e.missionName);
  }

  private lookUpLevels(missionName: string): void {
    const key = missionKey(missionName);
    if (!this.missionLevelsFn || this.levelCache.has(key) || this.levelLookups.has(key)) return;
    const lookup = this.missionLevelsFn(missionName)
      .then((info) => {
        this.levelCache.set(key, info);
      })
      .catch(() => {
        this.levelCache.set(key, null);
      })
      .finally(() => this.levelLookups.delete(key));
    this.levelLookups.set(key, lookup);
  }

  /** Resolves when the level lists asked for so far are in (tests; a status that should show them). */
  async levelsLoaded(): Promise<void> {
    this.lookUpAllLevels();
    while (this.levelLookups.size > 0) await Promise.all([...this.levelLookups.values()]);
  }

  private levelsFor(missionName: string): MissionLevels | null {
    return this.levelCache.get(missionKey(missionName)) ?? null;
  }

  private levelCountFor(missionName: string): number | null {
    return levelCountOf(this.levelsFor(missionName));
  }

  /**
   * "Opening level 'x.d3l'": the number of that level in the running mission. From the mission's level list when it
   * names the file (the expected number, else the next one, else the first, when a file is listed twice), else
   * counted: the expected level (a launch, a loop back, our `$warp`), else the one after the current.
   */
  private noteLevelNumber(level: string | null): void {
    const expected = this.expectedLevel;
    this.expectedLevel = null;
    const next = this.levelNumber !== null ? this.levelNumber + 1 : null;
    const missionName = this.running?.missionName ?? null;
    const listed = level && missionName ? this.levelsFor(missionName)?.levels : undefined;
    if (level && listed) {
      const key = levelKey(level);
      const matches = listed.filter((l) => levelKey(l.file) === key).map((l) => l.number);
      if (matches.length > 0) {
        this.levelNumber =
          expected !== null && matches.includes(expected) ? expected : next !== null && matches.includes(next) ? next : matches[0];
        return;
      }
    }
    if (missionName) this.lookUpLevels(missionName);
    this.levelNumber = expected ?? next;
  }

  /** The running entry's last level, or null when neither its endLevel nor its mission's level count is known. */
  private runningLastLevel(): number | null {
    const entry = this.runningEntry();
    if (!entry || !this.running) return null;
    return lastLevelOf(entry, this.levelCountFor(this.running.missionName));
  }

  /**
   * Whether the server is on the running entry's last level. True when that is not known (no playlist, the entry or
   * the level not known): the vote and the "Game ending" lines then run on every level, as before levels existed.
   */
  private onEntryLastLevel(): boolean {
    if (!this.activePlaylist || this.levelNumber === null) return true;
    const last = this.runningLastLevel();
    return last === null || this.levelNumber >= last;
  }

  /**
   * "Ending level." ends the running entry: the server is on its last level, as far as is known. While an activation
   * is pending it ends the level the server is on, whatever its mission: some missions never print "Mission over."
   * (their last level branches back to the first), so the entry is loaded at the first level end.
   */
  private entryEndsHere(): boolean {
    if (!this.activePlaylist || this.status !== "active" && this.status !== "voting") return false;
    if (this.needsInitialSync) return true;
    if (this.levelNumber === null) return false;
    const last = this.runningLastLevel();
    return last !== null && this.levelNumber >= last;
  }

  /** The level that ends is the mission's last: "Mission over." follows. */
  private onMissionLastLevel(): boolean {
    const count = this.running ? this.levelCountFor(this.running.missionName) : null;
    return count !== null && this.levelNumber !== null && this.levelNumber >= count;
  }

  /** Save the level number, so that a Pyrodeck restart goes on from it with the server it re-attaches to. */
  private saveLevelNumber(): void {
    if (this.status !== "active" || this.needsInitialSync || !this.running) return;
    this.saveState().catch(() => {});
  }

  // ---------------------------------------------------------------------------
  // The switch to another level of the running mission (no restart)
  // ---------------------------------------------------------------------------

  /** The next entry is in the mission the server runs: wait for the level it loads next, then move it on from there. */
  private startSwitch(next: PlaylistEntry): void {
    this.status = "switching";
    this.switchEntry = next;
    this.switchTarget = firstLevelOf(next, this.levelCountFor(next.missionName));
    this.switchPhase = "level";
    this.switchHumansExpected = this.humansFn?.() ?? 0;
    this.switchSeen.clear();
    this.switchTimers.push(setTimeout(() => this.onSwitchLevelTimeout(), SWITCH_LEVEL_WAIT_MS));
    console.log(`[Playlist] Next: "${next.label}", level ${this.switchTarget} of the running mission; no restart`);
    this.saveState().catch(() => {});
    this.emit("statusChanged");
  }

  /**
   * A level opened while switching. Returns true when the switch is done and the level is the entry's (time it as
   * usual), false while the server is still to be moved on.
   */
  private onSwitchLevelLoading(): boolean {
    if (this.switchPhase === "target") {
      // Our `$warp`'s level (its number was set from the warp's target or the level list).
      this.finishSwitch();
      return true;
    }
    this.clearSwitchTimers();
    if (this.levelNumber === this.switchTarget) {
      this.finishSwitch();
      return true;
    }
    this.switchPhase = "warp";
    this.holdSwitchLevel();
    return false;
  }

  /** The level after the entry's end is up: hold everyone in it, and send the server on once the humans are back. */
  private holdSwitchLevel(): void {
    const entry = this.switchEntry;
    if (this.status !== "switching" || !entry) return;
    this.holdForSwitch(entry);
    if (this.switchHumansExpected === 0) {
      this.switchTimers.push(setTimeout(() => this.switchWarp(), HOLD_LEVEL_SETTLE_MS));
      return;
    }
    this.switchTimers.push(setTimeout(() => this.onSwitchPlayersTimeout(), SWITCH_PLAYERS_WAIT_MS));
    this.scheduleSwitchPoll();
  }

  /** `$wait on` and the reason, once per switch. */
  private holdForSwitch(entry: PlaylistEntry): void {
    if (this.waitSent) return;
    this.sendCommandFn?.("$wait on").catch(() => {});
    this.waitSent = true;
    this.sendCommandFn?.(sayToAll(`Changing to ${entry.label}. One more level load, stay connected.`)).catch(() => {});
  }

  private scheduleSwitchPoll(): void {
    if (this.switchPollTimer) clearTimeout(this.switchPollTimer);
    this.switchPollTimer = setTimeout(() => {
      this.switchPollTimer = null;
      this.pollSwitchPlayers();
    }, HOLD_PLAYERS_POLL_MS);
  }

  /** Read `$players` while the players are held for a switch: the warp waits for everyone to be back in the level. */
  private pollSwitchPlayers(): void {
    const entry = this.switchEntry;
    if (this.status !== "switching" || this.switchPhase !== "warp" || !entry || !this.sendCommandFn) return;
    const waiting = () => this.status === "switching" && this.switchEntry === entry && this.switchPhase === "warp";
    this.sendCommandFn(PLAYERS_COMMAND)
      .then((reply) => {
        if (!waiting()) return;
        const parsed = parsePlayers(reply);
        const names = parsed ? humansIn(parsed).map((p) => p.name) : [];
        if (names.length > 0) this.humansSeenFn?.(names);
        for (const n of names) this.switchSeen.add(n.toLowerCase());
        if (this.switchSeen.size >= this.switchHumansExpected) {
          this.switchWarp();
          return;
        }
        this.scheduleSwitchPoll();
      })
      .catch(() => {
        if (waiting()) this.scheduleSwitchPoll();
      });
  }

  /** Not everyone came back into the level in time: send the server on anyway. */
  private onSwitchPlayersTimeout(): void {
    if (this.status !== "switching" || this.switchPhase !== "warp") return;
    console.warn(
      `[Playlist] ${this.switchSeen.size} of ${this.switchHumansExpected} players back in the level after ` +
        `${SWITCH_PLAYERS_WAIT_MS / 1000} s; sending $warp ${this.switchTarget}`,
    );
    this.switchWarp();
  }

  /** The level the server loads after the entry's end never opened: send the warp anyway. */
  private onSwitchLevelTimeout(): void {
    if (this.status !== "switching" || this.switchPhase !== "level") return;
    console.warn(`[Playlist] No level opened after the entry's end; sending $warp ${this.switchTarget} anyway`);
    this.switchWarp();
  }

  /** Hold the players, say why, and send the server to the next entry's first level. */
  private switchWarp(): void {
    if (this.status !== "switching" || !this.switchEntry || this.switchPhase === "target") return;
    this.clearSwitchTimers();
    this.switchPhase = "target";
    this.holdForSwitch(this.switchEntry);
    this.expectedLevel = this.switchTarget;
    this.sendCommandFn?.(`$warp ${this.switchTarget}`).catch(() => {});
    this.switchTimers.push(setTimeout(() => this.onSwitchTargetTimeout(), SWITCH_TARGET_WAIT_MS));
  }

  /** The target level never opened after the warp: let the players go, and count the entry as running. */
  private onSwitchTargetTimeout(): void {
    if (this.status !== "switching" || this.switchPhase !== "target") return;
    console.warn(`[Playlist] Level ${this.switchTarget} did not open after $warp; letting the players go`);
    this.finishSwitch();
  }

  /** The server runs the switch's entry: let the players go, save the position. */
  private finishSwitch(): void {
    const entry = this.switchEntry;
    this.endSwitch(true);
    if (!entry || this.status !== "switching") return;
    this.status = "active";
    this.setRunning(entry);
    this.closedVote = null;
    console.log(`[Playlist] Now playing "${entry.label}" (level ${this.levelNumber ?? "?"}), no restart`);
    this.saveState().catch(() => {});
    this.emit("statusChanged");
  }

  /** Clear the switch's timers and state; with `release`, let held players go (`$wait off`). */
  private endSwitch(release: boolean): void {
    this.clearSwitchTimers();
    this.switchEntry = null;
    this.switchPhase = null;
    if (release) this.releaseWait();
  }

  private clearSwitchTimers(): void {
    for (const t of this.switchTimers) clearTimeout(t);
    this.switchTimers = [];
    if (this.switchPollTimer) clearTimeout(this.switchPollTimer);
    this.switchPollTimer = null;
  }

  // ---------------------------------------------------------------------------
  // The hold between a mission's end and the restart
  // ---------------------------------------------------------------------------

  private holdSecondsOf(playlist: Playlist): number {
    const raw = playlist.holdSeconds;
    const s = typeof raw === "number" && Number.isFinite(raw) ? raw : DEFAULT_HOLD_SECONDS;
    return Math.max(0, Math.min(MAX_HOLD_SECONDS, Math.round(s)));
  }

  /** A human may be on: counted, or not known (a hold is the safe side then). */
  private humansOn(): boolean {
    if (!this.humansFn) return false;
    const n = this.humansFn();
    return n === null || n > 0;
  }

  /**
   * The entry is over (its last level or the mission ended): wait for the level the server loads next (the mission's
   * first after "Mission over.", else the one after the entry's last), then hold. The clients follow the server into
   * that level, so when the restart comes they are in a live game, where a player can quit from the menu and where
   * the server's `quit` reaches them, instead of loading a level from a server that has gone.
   */
  private startHold(entry: PlaylistEntry, seconds: number): void {
    this.status = "holding";
    this.holdEntry = entry;
    this.holdSecondsLeft = seconds;
    this.holdEndsAt = null;
    this.holdAwaitingLevel = true;
    this.holdSeen.clear();
    this.holdTimers.push(setTimeout(() => this.beginHoldFreeze(), HOLD_LEVEL_WAIT_MS));
    console.log(
      `[Playlist] ${this.holdAfterMissionEnd ? "Mission" : "Entry"} over: holding ${seconds}s before the restart into "${entry.label}"`,
    );
    this.saveState().catch(() => {});
    this.emit("statusChanged");
  }

  /** The loop-back level is loading: hold the server once it is up. */
  private onHoldLevelLoading(): void {
    if (!this.holdAwaitingLevel) return;
    this.holdAwaitingLevel = false;
    this.clearHoldTimers();
    this.holdTimers.push(setTimeout(() => this.beginHoldFreeze(), HOLD_LEVEL_SETTLE_MS));
  }

  /** The level is up: hold everyone in it, and wait for a human to be back before counting down. */
  private beginHoldFreeze(): void {
    if (this.status !== "holding" || !this.holdEntry || this.holdAwaitingPlayers || this.holdEndsAt !== null) return;
    this.clearHoldTimers();
    this.holdAwaitingLevel = false;
    this.holdAwaitingPlayers = true;
    this.sendCommandFn?.("$wait on").catch(() => {});
    this.waitSent = true;
    this.holdTimers.push(setTimeout(() => this.onHoldPlayersTimeout(), HOLD_PLAYERS_WAIT_MS));
    this.scheduleHoldPoll(HOLD_PLAYERS_POLL_MS);
  }

  /** A console line during a hold: a human's join line means a client has finished loading the loop-back level. */
  private watchForHumanJoin(trimmed: string): void {
    const star = trimmed.indexOf("*"); // a join line can follow load progress on the same line
    if (star < 0) return;
    const parsed = parseConsoleLine(trimmed.slice(star));
    if (parsed?.kind !== "join" || isBotName(parsed.name)) return;
    this.humansBackInLevel([parsed.name]);
  }

  /**
   * Humans are back in the level during the hold (a join line, or `$players`): the first starts the countdown; one
   * not seen before while it runs missed its opening lines and gets them again.
   */
  private humansBackInLevel(names: string[]): void {
    if (this.status !== "holding" || names.length === 0) return;
    const fresh = names.filter((n) => !this.holdSeen.has(n.toLowerCase()));
    for (const n of names) this.holdSeen.add(n.toLowerCase());
    if (this.holdAwaitingPlayers) {
      this.beginHoldCountdown();
    } else if (this.holdEndsAt !== null && this.holdEntry && fresh.length > 0) {
      // The countdown is running and this player missed its opening lines.
      const left = Math.round((this.holdEndsAt - Date.now()) / 1000);
      if (left >= HOLD_REPEAT_MIN_S) this.sayHoldOpening(left, this.holdEntry);
    }
  }

  /** Read `$players` during the hold (see HOLD_PLAYERS_POLL_MS). */
  private scheduleHoldPoll(ms: number): void {
    if (this.holdPollTimer) clearTimeout(this.holdPollTimer);
    this.holdPollTimer = setTimeout(() => {
      this.holdPollTimer = null;
      this.pollHoldPlayers();
    }, ms);
  }

  private pollHoldPlayers(): void {
    const entry = this.holdEntry;
    if (this.status !== "holding" || !entry || !this.sendCommandFn) return;
    const again = () => {
      if (this.status !== "holding" || this.holdEntry !== entry || this.holdAwaitingLevel) return;
      this.scheduleHoldPoll(this.holdEndsAt === null ? HOLD_PLAYERS_POLL_MS : HOLD_COUNTDOWN_POLL_MS);
    };
    this.sendCommandFn(PLAYERS_COMMAND)
      .then((reply) => {
        if (this.status !== "holding" || this.holdEntry !== entry) return;
        this.humansListed(reply);
        again();
      })
      .catch(again);
  }

  /** A `$players` reply: the humans it lists count for the roster, and during a hold they are back in the level. */
  private humansListed(reply: string): void {
    const parsed = parsePlayers(reply);
    if (!parsed) return;
    const names = humansIn(parsed).map((p) => p.name);
    if (names.length === 0) return;
    this.humansSeenFn?.(names);
    this.humansBackInLevel(names);
  }

  /** Nobody came back in time: count down for clients still loading, or restart at once if the server is empty. */
  private onHoldPlayersTimeout(): void {
    if (!this.holdAwaitingPlayers) return;
    if (this.humansFn && this.humansFn() === 0) {
      console.log("[Playlist] Hold: nobody came back into the level; restarting now");
      this.finishHold();
      return;
    }
    this.beginHoldCountdown();
  }

  private sayHoldOpening(seconds: number, entry: PlaylistEntry): void {
    const send = (cmd: string) => {
      this.sendCommandFn?.(cmd).catch(() => {});
    };
    const over = this.holdAfterMissionEnd ? "Mission over." : "Level over.";
    send(sayToAll(`${over} The server restarts in ${seconds} seconds for ${entry.label}.`));
    send(sayToAll("To play on, quit now (Esc) and join again in a minute."));
  }

  private beginHoldCountdown(): void {
    if (this.status !== "holding" || !this.holdEntry || this.holdEndsAt !== null) return;
    this.clearHoldTimers();
    this.holdAwaitingPlayers = false;
    const entry = this.holdEntry;
    const seconds = this.holdSecondsLeft;
    this.holdEndsAt = Date.now() + seconds * 1000;

    const send = (cmd: string) => {
      this.sendCommandFn?.(cmd).catch(() => {});
    };
    this.sayHoldOpening(seconds, entry);
    for (const s of HOLD_ANNOUNCE_S) {
      if (s >= seconds) continue;
      this.holdTimers.push(
        setTimeout(() => send(sayToAll(`Restarting into ${entry.label} in ${s} seconds.`)), (seconds - s) * 1000),
      );
    }
    this.holdTimers.push(setTimeout(() => this.finishHold(), seconds * 1000));
    this.emit("statusChanged");
  }

  private finishHold(): void {
    if (this.status !== "holding" || !this.holdEntry) return;
    const entry = this.holdEntry;
    this.endHold(false); // the server quits held; a rotation the launcher calls off releases it (rotationSkipped)
    this.rotateTo(entry);
    this.emit("statusChanged");
  }

  /** Clear the hold's timers and state; with `release`, let the players go again (`$wait off`). */
  private endHold(release: boolean): void {
    this.clearHoldTimers();
    if (this.holdPollTimer) clearTimeout(this.holdPollTimer);
    this.holdPollTimer = null;
    this.holdSeen.clear();
    this.holdEntry = null;
    this.holdEndsAt = null;
    this.holdAwaitingLevel = false;
    this.holdAwaitingPlayers = false;
    this.holdSecondsLeft = 0;
    if (release) this.releaseWait();
  }

  private releaseWait(): void {
    if (!this.waitSent) return;
    this.waitSent = false;
    this.sendCommandFn?.("$wait off").catch(() => {});
  }

  private clearHoldTimers(): void {
    for (const t of this.holdTimers) clearTimeout(t);
    this.holdTimers = [];
  }

  /**
   * The operator took over (a manual stop or start) during a hold or a switch: call it off and let the players go.
   * The playlist stays active; the next entry end rotates again. A switch called off leaves the server in the
   * mission it runs, so its entry counts as running.
   */
  cancelHold(): void {
    if (this.status === "switching") {
      const entry = this.switchEntry;
      console.log(`[Playlist] Switch to "${entry?.label}" called off`);
      this.endSwitch(true);
      this.status = "active";
      if (entry) this.setRunning(entry);
      this.saveState().catch(() => {});
      this.emit("statusChanged");
      return;
    }
    if (this.status !== "holding") return;
    console.log(`[Playlist] Hold before "${this.holdEntry?.label}" called off`);
    this.endHold(true);
    this.status = "active";
    this.saveState().catch(() => {});
    this.emit("statusChanged");
  }

  /**
   * The launcher called a rotation off before stopping the server (an incompatible entry, a missing path): the
   * current mission keeps running, so let the held players go. The entry the server ran stays the running one.
   * When no running entry is known (the rotation was to take the server over: an activation's, or one resumed after
   * a Pyrodeck restart), the playlist goes on taking it over from the entry after the skipped one, by the mode's
   * rule: as after an activation, the next level end or the next launch loads it.
   */
  rotationSkipped(): void {
    this.releaseWait();
    if (this.status === "restarting") {
      this.status = "active";
      if (this.running === null && this.activePlaylist) {
        this.advanceAndGetEntry();
        this.needsInitialSync = true;
        this.closedVote = null; // the vote's winner is not the next entry any more
      }
      this.saveState().catch(() => {});
      this.emitTimerUpdate();
    }
  }

  /**
   * Returns the playlist's current entry IF an initial sync is still pending,
   * and clears the pending flag. Called by the launcher's start handler so the
   * first level loaded matches the playlist instead of whatever's in the cfg.
   */
  consumeInitialSync(): PlaylistEntry | null {
    if (!this.needsInitialSync || !this.activePlaylist) return null;
    this.needsInitialSync = false;
    this.restoredRotation = null;
    const entry = this.activePlaylist.entries[this.currentIndex] ?? null;
    this.setRunning(entry);
    this.levelNumber = null;
    this.saveState().catch(() => {});
    return entry;
  }

  /**
   * Pyrodeck has logged in to a server it re-attached to at startup, one started at `startedAt`. Settles an entry
   * the last run saved as not yet the server's (PlaylistState.pending):
   * - a restart handed to the launcher before this server started: this is the restarted server, and it runs the
   *   entry. The next mission end goes past it.
   * - a hold, or a restart handed over after this server started: this is the old server, its mission is over and it
   *   may be held, so the restart into the entry happens now, without a second hold. Returns true then.
   * - a switch inside the mission: the server may be held on another level of it, so it is sent to the entry's first
   *   level now (`$warp`) and let go once that level opens. Returns true then.
   * - an activation: nothing to do; the server's next level end loads the entry, as without the restart.
   */
  reattached(startedAt: Date): boolean {
    const kind = this.restoredRotation;
    if (!kind || !this.activePlaylist || !this.needsInitialSync || this.pendingSince === null) return false;
    this.restoredRotation = null;
    if (kind === "restart" && startedAt.getTime() >= this.pendingSince) {
      this.needsInitialSync = false;
      this.setRunning(this.activePlaylist.entries[this.currentIndex] ?? null);
      this.levelNumber = null; // the restarted server's level, not the one saved before the restart
      this.saveState().catch(() => {});
      return false;
    }
    const entry = this.activePlaylist.entries[this.currentIndex];
    if (this.status !== "active" || !entry) return false;
    if (kind === "switch") {
      console.log(`[Playlist] The switch to "${entry.label}" was under way when Pyrodeck stopped; sending the server there now`);
      this.needsInitialSync = false;
      this.setRunning(entry); // the same mission file: only the level is still to change
      this.clearTimers();
      this.status = "switching";
      this.switchEntry = entry;
      this.switchTarget = firstLevelOf(entry, this.levelCountFor(entry.missionName));
      this.switchPhase = "warp";
      this.waitSent = false; // the players may be held or not: hold them again before the warp
      this.saveState().catch(() => {});
      this.emit("statusChanged");
      this.switchWarp();
      return true;
    }
    console.log(`[Playlist] The restart into "${entry.label}" was under way when Pyrodeck stopped; restarting now`);
    this.needsInitialSync = false;
    this.clearTimers();
    // The hold may have held this server (`$wait on`): a rotation the launcher calls off must let the players go.
    this.waitSent = true;
    this.rotateTo(entry);
    return true;
  }

  /**
   * The entry of a hold or restart the last run saved as under way (PlaylistState.pending) that nothing has settled
   * yet (reattached(), consumeInitialSync(), resumeRotation()); null otherwise, and while the playlist is paused.
   */
  rotationToResume(): PlaylistEntry | null {
    if (!this.restoredRotation || !this.activePlaylist || !this.needsInitialSync || this.status !== "active") return null;
    return this.activePlaylist.entries[this.currentIndex] ?? null;
  }

  /**
   * Pyrodeck has started and the server is down with no game left to re-attach to: the old game had quit, or was
   * stopped, before the new one was launched. The restart into the entry (rotationToResume) is handed to the launcher
   * now, as the rotation would have done, with no hold (nobody is on). The next mission end goes past the entry.
   * Returns false when there is nothing to resume.
   */
  resumeRotation(): boolean {
    const entry = this.rotationToResume();
    if (!entry) return false;
    this.restoredRotation = null;
    this.needsInitialSync = false;
    this.clearTimers();
    this.rotateTo(entry);
    return true;
  }

  // ---------------------------------------------------------------------------
  // Voting
  // ---------------------------------------------------------------------------

  private scheduleVoting(secondsLeft: number): void {
    if (!this.activePlaylist) return;
    // A vote has already closed for the current level and we're waiting on
    // "Ending level." to rotate. Don't re-open voting mid-window.
    if (this.pendingWinner) return;
    const { preAnnounceSeconds, voteOpenSeconds } = this.activePlaylist.voting;

    this.clearVoteTimers();

    const announceIn = (secondsLeft - preAnnounceSeconds) * 1000;
    const closeAfter = voteOpenSeconds * 1000;

    if (announceIn > 0) {
      this.preAnnounceTimer = setTimeout(() => {
        this.openVoting(closeAfter);
      }, announceIn);
    } else if (secondsLeft > 10) {
      // We're already inside the announce window — open immediately
      this.openVoting(closeAfter);
    }
  }

  private openVoting(closeAfterMs: number): void {
    if (!this.activePlaylist || this.status !== "active") return;

    // Stale winner from a prior vote (e.g. after $settimelimit re-opens voting)
    // must not survive into the new round, nor its move of the position.
    this.dropClosedVote();
    this.status = "voting";
    this.votes.clear();
    this.voteOptions = this.buildVoteOptions();
    this.voteDeadline = Date.now() + closeAfterMs;

    this.emit("voteAnnounce", this.voteOptions, closeAfterMs, this.voteStayId);

    // Re-announce periodically — D3 chat only shows the last ~2 lines, so a
    // reminder keeps the options visible for players joining mid-window.
    this.voteReminderInterval = setInterval(() => {
      if (this.status === "voting" && this.voteOptions.length > 0) {
        this.emit("voteReminder", this.voteOptions, this.voteDeadline, this.voteStayId);
      }
    }, PlaylistManager.VOTE_REMINDER_INTERVAL_MS);

    // Vote timer firing means the vote window CLOSED, not that the level ended.
    // Store the winner as pendingWinner; rotation happens when "Ending level." fires.
    this.voteTimer = setTimeout(() => {
      this.tallyVotes(false);
    }, closeAfterMs);
  }

  /**
   * Close the vote window and determine the winner.
   *
   * @param rotateNow
   *   - `true`: rotate immediately (vote was still open when the level ended;
   *     D3 already ended the level, so we should swap missions right away).
   *   - `false` (default): store the winner as `pendingWinner` and wait for
   *     "Ending level." to fire. Prevents cutting the level short when the
   *     vote window closes before the game timer expires.
   */
  private tallyVotes(rotateNow: boolean = false): void {
    if (!this.activePlaylist) return;

    // Snapshot before clearVoteTimers wipes voteOptions/votes
    const options = this.voteOptions.slice();
    const voteEntries = Array.from(this.votes.values());
    const stayId = this.voteStayId;

    this.clearVoteTimers();

    if (options.length === 0) {
      if (rotateNow) this.triggerRotate();
      return;
    }

    const counts = new Array<number>(options.length).fill(0);
    for (const vote of voteEntries) {
      if (vote.optionIndex < counts.length) {
        counts[vote.optionIndex]++;
      }
    }

    // Winner: most votes; ties go to lowest index ("first option wins")
    let maxVotes = -1;
    let winnerIdx = 0;
    for (let i = 0; i < counts.length; i++) {
      if (counts[i] > maxVotes) {
        maxVotes = counts[i];
        winnerIdx = i;
      }
    }

    const winner = options[winnerIdx];
    this.closedVote = winner;
    this.lateVoteReplied.clear();
    this.emit("voteResult", winner, counts, winner.id === stayId);

    // Set currentIndex to the winner so the next natural advance moves past it.
    const indexBefore = this.currentIndex;
    const entryIdx = this.activePlaylist.entries.findIndex((e) => e.id === winner.id);
    if (entryIdx !== -1) {
      this.currentIndex = entryIdx;
    }

    if (rotateNow) {
      this.triggerRotate(winner);
    } else {
      // Defer rotation until the level actually ends. A level end that does not rotate puts the position back.
      this.pendingWinner = winner;
      this.indexBeforeVote = indexBefore;
    }
  }

  /**
   * Build the vote options list — pick up to `optionCount` upcoming missions
   * (excluding the current one), then the running entry as one more option,
   * "Stay on X" (voteStayId), when the server runs a known entry. While an
   * activation is pending the server's mission is not known, so there is no
   * "Stay": the entry the playlist starts with is the first option, so that a
   * vote nobody casts starts the playlist there, and the others follow.
   */
  private buildVoteOptions(): PlaylistEntry[] {
    if (!this.activePlaylist) return [];

    const { entries, mode, voting } = this.activePlaylist;
    const start = this.needsInitialSync ? (entries[this.currentIndex] ?? null) : null;
    const running = this.needsInitialSync ? null : this.runningEntry();
    this.voteStayId = running?.id ?? null;
    if (entries.length <= 1) {
      if (entries[0]?.id !== this.voteStayId) this.voteStayId = null;
      return entries.slice();
    }

    // One digit per option: with "Stay" there is room for eight others. A start entry is one of the options.
    const count = Math.min(voting.optionCount, running ? 8 : 9, start ? entries.length : entries.length - 1);
    const options: PlaylistEntry[] = start ? [start] : [];

    if (mode === "sequential") {
      // Offer the entries after current, in order
      for (let i = 1; options.length < count; i++) {
        const idx = (this.currentIndex + i) % entries.length;
        options.push(entries[idx]);
      }
    } else {
      // Shuffle or weighted: pick random distinct entries (excluding current)
      const pool = entries.filter((_, i) => i !== this.currentIndex);
      // Fisher-Yates partial shuffle
      for (let i = 0; i < pool.length && options.length < count; i++) {
        const j = i + Math.floor(Math.random() * (pool.length - i));
        [pool[i], pool[j]] = [pool[j], pool[i]];
        options.push(pool[i]);
      }
    }

    if (running && !options.some((o) => o.id === running.id)) options.push(running);
    return options;
  }

  // ---------------------------------------------------------------------------
  // The roster poll (see ROSTER_POLL_MS)
  // ---------------------------------------------------------------------------

  private scheduleRosterPoll(): void {
    this.stopRosterPoll();
    if (!this.activePlaylist) return;
    this.rosterTimer = setTimeout(() => {
      this.rosterTimer = null;
      if (this.rosterPollWanted()) this.sendCommandFn!(PLAYERS_COMMAND).then((r) => this.humansListed(r)).catch(() => {});
      this.scheduleRosterPoll();
    }, ROSTER_POLL_MS);
    this.rosterTimer.unref?.();
  }

  private stopRosterPoll(): void {
    if (this.rosterTimer) clearTimeout(this.rosterTimer);
    this.rosterTimer = null;
  }

  /** The roster reads nobody on, near the end of an entry that would restart the server with a hold before it. */
  private rosterPollWanted(): boolean {
    if (!this.activePlaylist || !this.sendCommandFn || !this.humansFn) return false;
    if (this.status !== "active" && this.status !== "voting") return false;
    if (this.holdSecondsOf(this.activePlaylist) === 0 || this.humansFn() !== 0) return false;
    if (!this.onEntryLastLevel()) return false;
    return this.gameEndAt === null || this.gameEndAt - Date.now() <= ROSTER_POLL_WINDOW_MS;
  }

  // ---------------------------------------------------------------------------
  // Index advancement
  // ---------------------------------------------------------------------------

  private advanceAndGetEntry(): PlaylistEntry {
    if (!this.activePlaylist) throw new Error("No active playlist");
    const { entries, mode } = this.activePlaylist;

    if (mode === "sequential") {
      this.currentIndex = (this.currentIndex + 1) % entries.length;
      return entries[this.currentIndex];
    }

    if (mode === "shuffle") {
      if (!this.shuffleOrder || this.shuffleOrder.length === 0) {
        this.buildShuffleOrder();
      }
      const idx = this.shuffleOrder!.shift()!;
      if (this.shuffleOrder!.length === 0) {
        this.buildShuffleOrder();
      }
      this.currentIndex = idx;
      return entries[idx];
    }

    // weighted
    const entry = this.weightedDraw();
    this.currentIndex = this.activePlaylist.entries.indexOf(entry);
    return entry;
  }

  private buildShuffleOrder(): void {
    if (!this.activePlaylist) return;
    const n = this.activePlaylist.entries.length;
    const order = Array.from({ length: n }, (_, i) => i);
    // Fisher-Yates
    for (let i = n - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    this.shuffleOrder = order;
  }

  private weightedDraw(): PlaylistEntry {
    const entries = this.activePlaylist!.entries;
    const weights = entries.map((e) => Math.max(1, e.weight ?? 1));
    const total = weights.reduce((a, b) => a + b, 0);
    let r = Math.random() * total;
    for (let i = 0; i < entries.length; i++) {
      r -= weights[i];
      if (r <= 0) return entries[i];
    }
    return entries[entries.length - 1];
  }

  private currentEntryOrNull(): PlaylistEntry | null {
    if (!this.activePlaylist) return null;
    return this.activePlaylist.entries[this.currentIndex] ?? null;
  }

  // ---------------------------------------------------------------------------
  // Timer helpers
  // ---------------------------------------------------------------------------

  private clearAnnounceTimers(): void {
    for (const t of this.announceTimers) clearTimeout(t);
    this.announceTimers = [];
  }

  private scheduleAnnounces(secondsLeft: number): void {
    this.clearAnnounceTimers();
    for (const threshold of PlaylistManager.ANNOUNCE_THRESHOLDS_S) {
      const fireIn = (secondsLeft - threshold) * 1000;
      if (fireIn <= 0) continue;
      const label = threshold >= 60
        ? `${threshold / 60} minute${threshold === 60 ? "" : "s"}`
        : `${threshold} seconds`;
      const t = setTimeout(() => {
        this.sendCommandFn?.(`say Game ending in ${label}!`).catch(() => {});
      }, fireIn);
      this.announceTimers.push(t);
    }
  }

  private clearTimers(): void {
    this.clearHoldTimers();
    this.clearSwitchTimers();
    this.clearVoteTimers();
    this.clearAnnounceTimers();
    this.cancelLevelEndWindow();
    if (this.reanchorTimer) {
      clearTimeout(this.reanchorTimer);
      this.reanchorTimer = null;
    }
  }

  private clearVoteTimers(): void {
    if (this.preAnnounceTimer) {
      clearTimeout(this.preAnnounceTimer);
      this.preAnnounceTimer = null;
    }
    if (this.voteTimer) {
      clearTimeout(this.voteTimer);
      this.voteTimer = null;
    }
    if (this.voteReminderInterval) {
      clearInterval(this.voteReminderInterval);
      this.voteReminderInterval = null;
    }
    this.voteOptions = [];
    this.voteStayId = null;
    this.voteDeadline = null;
    this.votes.clear();
    if (this.status === "voting") this.status = "active";
  }

  private emitTimerUpdate(): void {
    this.emit("timerUpdate", this.gameEndAt);
  }

  // ---------------------------------------------------------------------------
  // Utility parsers
  // ---------------------------------------------------------------------------

  /** Parse "M:SS", "MM:SS", or "H:MM:SS" timeLeft string to total seconds. */
  private parseTimeLeft(str: string): number {
    const parts = str.split(":").map((p) => parseInt(p, 10));
    if (parts.some((n) => isNaN(n))) return 0;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return 0;
  }

  /** Parse "Time Limit:" value: "None" → 0, "N minute(s)" → N */
  private parseTimeLimit(str?: string): number {
    if (!str || str === "None") return 0;
    const m = str.match(/^(\d+)/);
    return m ? parseInt(m[1], 10) : 0;
  }

  // ---------------------------------------------------------------------------
  // Persistence
  // ---------------------------------------------------------------------------

  /** Why the entry at currentIndex is not the server's yet, or null when it is. See PlaylistState.pending. */
  private pendingState(): PlaylistState["pending"] {
    if (!this.activePlaylist || this.pendingSince === null) return null;
    let kind: PendingKind | null = null;
    if (this.status === "holding") kind = "hold";
    else if (this.status === "switching") kind = "switch";
    else if (this.status === "restarting") kind = "restart";
    else if (this.needsInitialSync) kind = this.restoredRotation ?? "activation";
    return kind ? { kind, since: this.pendingSince } : null;
  }

  /**
   * Save the state as it is now. Called at every change of position: activation, a rotation's hold and its hand-off
   * to the launcher, the healthy restart, a launch that loads the entry, a switch and its end, a level change.
   */
  private saveState(): Promise<void> {
    const state: PlaylistState = {
      activePlaylistId: this.activePlaylist?.id ?? null,
      currentIndex: this.currentIndex,
      // A copy: the write is queued, and the next rotation shifts the live array before an earlier write runs.
      shuffleOrder: this.shuffleOrder ? [...this.shuffleOrder] : null,
      paused:
        this.status === "paused" && this.pausedReason
          ? { reason: this.pausedReason, at: this.pausedAt ?? Date.now() }
          : null,
      pending: this.pendingState(),
      levelNumber: this.levelNumber,
      runningEntryId: this.running?.id ?? null,
    };
    const write = this.stateWrites.then(() => this.writeState(state));
    this.stateWrites = write;
    return write;
  }

  private async writeState(state: PlaylistState): Promise<void> {
    try {
      await fs.mkdir(path.dirname(this.statePath), { recursive: true });
      // Written whole, then renamed over the old file: a Pyrodeck stopped mid-write leaves the last state.
      const tmp = `${this.statePath}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(state, null, 2));
      await fs.rename(tmp, this.statePath);
    } catch {
      // State persistence is best-effort
    }
  }

  async restoreState(): Promise<void> {
    try {
      const raw = await fs.readFile(this.statePath, "utf-8");
      const state = JSON.parse(raw) as PlaylistState;
      if (state.activePlaylistId) {
        try {
          const playlist = await this.read(state.activePlaylistId);
          const n = playlist.entries.length;
          const isIndex = (i: unknown): i is number => Number.isInteger(i) && (i as number) >= 0 && (i as number) < n;
          this.activePlaylist = playlist;
          this.status = "active";
          this.currentIndex = isIndex(state.currentIndex) ? state.currentIndex : 0;
          this.shuffleOrder =
            Array.isArray(state.shuffleOrder) && state.shuffleOrder.every(isIndex) ? state.shuffleOrder : null;
          const pending = state.pending;
          if (pending && PENDING_KINDS.includes(pending.kind) && Number.isFinite(pending.since)) {
            // The entry is not the server's yet: it comes next (reattached(), consumeInitialSync()).
            this.needsInitialSync = true;
            this.pendingSince = pending.since;
            this.restoredRotation = pending.kind === "activation" ? null : pending.kind;
          } else {
            // The server runs the saved entry, on the saved level when the server is the same (re-attached).
            const running = playlist.entries.find((e) => e.id === state.runningEntryId);
            this.setRunning(running ?? playlist.entries[this.currentIndex] ?? null);
            const level = state.levelNumber;
            this.levelNumber = typeof level === "number" && Number.isInteger(level) && level >= 1 ? level : null;
          }
          this.lookUpAllLevels();
          this.scheduleRosterPoll();
          if (state.paused) {
            this.status = "paused";
            this.pausedReason = state.paused.reason;
            this.pausedAt = state.paused.at;
          }
        } catch {
          // Playlist was deleted — clear state
        }
      }
    } catch {
      // No saved state
    }
  }
}

/**
 * The entry a saved playlist state's rotation was restarting the server into (PlaylistManager.rotationToResume),
 * read without a server: for the state a deleted profile's server left.
 */
export async function savedRotationToResume(configDir: string, statePath: string): Promise<PlaylistEntry | null> {
  const mgr = new PlaylistManager(configDir, { statePath });
  await mgr.restoreState();
  return mgr.rotationToResume();
}
