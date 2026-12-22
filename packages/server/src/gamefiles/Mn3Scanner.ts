import fs from "node:fs/promises";
import path from "node:path";
import { readMsnUrls } from "./Mn3UrlRewriter.js";

/**
 * Mission (.mn3) game-mode compatibility scanner.
 *
 * A .mn3 is a HOG2 archive (cfile/hogfile.h) containing a .msn text file whose
 * KEYWORDS line declares author-supplied compatibility tags. The KEYWORDS line is
 * read as the engine's GetMissionInfo() reads it and matched as its
 * MissionGetKeywords() matches it (both in Descent3/Mission.cpp), quirks
 * included: the dedicated server refuses a mode exactly when MissionGetKeywords()
 * does (multi_server.cpp, CheckMissionForScript()).
 * HOG layout prototype: tools/mn3info.py in the engine fork (spec Addendum A).
 */

/** One level of a mission, from the .msn's `LEVEL n` / `MINE file` lines. */
export interface MissionLevel {
  /** 1-based, as SetLevel= and `$warp` take it. */
  number: number;
  /** The level file (e.g. "TheCore.d3l"), as the server's "Opening level 'TheCore.d3l'..." line names it. */
  file: string;
}

/** Per-mode compatibility: maxTeams is only meaningful when compatible. */
export interface ModeSupport {
  compatible: boolean;
  maxTeams: number;
}

export interface Mn3Info {
  /** Filename within the missions directory (e.g. "bedlam.mn3"). */
  file: string;
  /** Display name from the .msn NAME line, or null if absent/unreadable. */
  name: string | null;
  numLevels: number | null;
  /** The levels the .msn lists, by number (empty when unreadable). */
  levels: MissionLevel[];
  /** The comma-separated KEYWORDS value as the engine reads it (readMsnKeywords); "" when the line is absent. */
  keywords: string;
  multi: boolean;
  /** Mission-level URL lines: the download links the server offers clients (max 5). */
  urls: string[];
  /** Set when the file could not be parsed (bad magic, no .msn, I/O error). */
  error?: string;
  /** Keyed by normalized script basename ("ctf", "teamanarchy", ...). */
  modes: Record<string, ModeSupport>;
}

const HOG2_MAGIC = "HOG2";
const HEADER_SIZE = 68;
const ENTRY_SIZE = 48;
const MAX_NET_PLAYERS = 32;

/**
 * Requirement strings from netgames/(mode)/ options->requirements, verified in
 * engine source. Keys are .d3m basenames normalized via normalizeScriptKey()
 * ("team anarchy.d3m" -> "teamanarchy", "co-op.d3m" -> "coop").
 * Semantics (MissionGetKeywords):
 *   MINGOALS<n>  -> the mission's goal count must be at least n
 *   GOALPERTEAM  -> max supported teams = the mission's goal count
 *   <anything>   -> a mission keyword must equal it (case-insensitive)
 */
const MODE_REQUIREMENTS: Record<string, string> = {
  anarchy: "",
  teamanarchy: "",
  hyperanarchy: "",
  ctf: "MINGOALS2,GOALPERTEAM",
  hoard: "MINGOALS1",
  entropy: "ENTROPY",
  monsterball: "MINGOALS2,GOALPERTEAM,SPEC1",
  coop: "COOP",
  roboanarchy: "COOP",
};

/** Whether a normalized script key is a stock mode the scanner can judge. */
export function isKnownModeKey(key: string): boolean {
  return key in MODE_REQUIREMENTS;
}

/** Normalize a .d3m script name for MODE_REQUIREMENTS lookup. */
export function normalizeScriptKey(script: string): string {
  return script
    .replace(/\.d3m$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

/**
 * Read the HOG2 container and return the .msn text, or throw on a bad file. The engine reads the .msn named after
 * the archive (Mission.cpp MN3_TO_MSN_NAME: "<stem>.msn", d3_2 reads d3.msn); a mission without one falls back to
 * its first .msn, as Mn3UrlRewriter does.
 */
async function readMsnText(filePath: string): Promise<string | null> {
  let stem = path.basename(filePath).replace(/\.mn3$/i, "");
  if (stem.toLowerCase() === "d3_2") stem = "d3";
  const wanted = `${stem}.msn`.toLowerCase();
  const handle = await fs.open(filePath, "r");
  try {
    const header = Buffer.alloc(HEADER_SIZE);
    const { bytesRead } = await handle.read(header, 0, HEADER_SIZE, 0);
    if (bytesRead < HEADER_SIZE || header.toString("latin1", 0, 4) !== HOG2_MAGIC) {
      throw new Error("not a HOG2 container");
    }
    const nfiles = header.readUInt32LE(4);
    const dataOffset = header.readUInt32LE(8);

    const table = Buffer.alloc(nfiles * ENTRY_SIZE);
    const tableRead = await handle.read(table, 0, table.length, HEADER_SIZE);
    if (tableRead.bytesRead < table.length) {
      throw new Error("truncated entry table");
    }

    // Payloads are sequential in entry order starting at dataOffset.
    let offset = dataOffset;
    let msn: { offset: number; len: number } | null = null;
    for (let i = 0; i < nfiles; i++) {
      const base = i * ENTRY_SIZE;
      const nul = table.indexOf(0, base);
      const nameEnd = nul >= base && nul < base + 36 ? nul : base + 36;
      const name = table.toString("latin1", base, nameEnd).toLowerCase();
      const len = table.readUInt32LE(base + 40);
      if (name === wanted) {
        msn = { offset, len };
        break;
      }
      if (!msn && name.endsWith(".msn")) msn = { offset, len };
      offset += len;
    }
    if (!msn) return null;
    const blob = Buffer.alloc(msn.len);
    const blobRead = await handle.read(blob, 0, msn.len, msn.offset);
    return blob.toString("latin1", 0, blobRead.bytesRead);
  } finally {
    await handle.close();
  }
}

// The engine's C string handling, character for character. The .msn is read as latin1 (one character per byte);
// isspace() and case folding are the C locale's, ASCII only.

/** isspace() in the C locale: space, \t, \n, \v, \f, \r. */
function isCSpace(c: number): boolean {
  return c === 0x20 || (c >= 0x09 && c <= 0x0d);
}

/** Upper case as stricmp() and strnicmp() fold it (strcasecmp in the C locale): ASCII letters only. */
function upperAscii(s: string): string {
  return s.replace(/[a-z]+/g, (m) => m.toUpperCase());
}

/** The C string that starts at `at` in `mem`: its characters up to the first NUL. */
function cString(mem: Uint8Array, at: number): string {
  let end = at;
  while (end < mem.length && mem[end] !== 0) end++;
  return Buffer.from(mem.buffer, mem.byteOffset + at, end - at).toString("latin1");
}

/** CleanupStr() (misc/pstring.cpp): trim isspace() from both ends, then keep at most destlen - 1 characters. */
function cleanupStr(src: string, destlen: number): string {
  let start = 0;
  let end = src.length;
  while (start < end && isCSpace(src.charCodeAt(start))) start++;
  while (end > start && isCSpace(src.charCodeAt(end - 1))) end--;
  return src.slice(start, Math.min(end, start + destlen - 1));
}

const LONG_MAX = 2n ** 63n - 1n;
const LONG_MIN = -(2n ** 63n);

/**
 * atoi() as glibc implements it, (int)strtol(s, NULL, 10): leading isspace(), an optional sign, then digits; 0 when
 * there are none. strtol() saturates at the 64-bit long range and the cast to int keeps the low 32 bits.
 */
function cAtoi(s: string): number {
  const m = /^[ \t\n\v\f\r]*([+-]?[0-9]+)/.exec(s);
  if (!m) return 0;
  let v = BigInt(m[1]);
  if (v > LONG_MAX) v = LONG_MAX;
  else if (v < LONG_MIN) v = LONG_MIN;
  return Number(BigInt.asIntN(32, v));
}

/** GetMissionInfo()'s line buffers (Mission.cpp): char srcline[128], command[32], operand[96]. */
const MSN_LINE_SIZE = 128;
const MSN_COMMAND_SIZE = 32;
const MSN_OPERAND_SIZE = 96;

/**
 * Byte offsets in tMissionInfo (Mission.h), which GetMissionInfo() fills: name[32], author[32], desc[128], the bools
 * multi, single and training, padding, int n_levels, then keywords[MAX_KEYWORDLEN].
 */
const MI_DESC = 64;
const MI_MULTI = 192;
const MI_SINGLE = 193;
const MI_TRAINING = 194;
const MI_NUM_LEVELS = 196;
const MI_KEYWORDS = 200;
const MAX_KEYWORDLEN = 300;

/**
 * The KEYWORDS operand of .msn text, as the engine's GetMissionInfo() (Mission.cpp) reads it:
 * - A line ends at CR, LF or CR LF (cfgetc() in text mode); an empty line is skipped. Reading stops at the first
 *   LEVEL line, so a KEYWORDS line after it is never read; of several KEYWORDS lines before it, the last counts.
 * - cf_ReadString() keeps a line's first 127 characters. strtok(srcline, " \t") ends the first token at the next
 *   space or tab; the command is srcline trimmed by CleanupStr() (31 characters at most), compared case-insensitively.
 * - The operand is CleanupStr(srcline + strlen(command) + 1): trimmed, 95 characters at most. That offset assumes
 *   the line does not start with whitespace; on an indented line it lands inside the command ("  KEYWORDS GOALS2"
 *   reads "S").
 * - With nothing after the command ("KEYWORDS" alone) the offset lies past the line's terminator, in what an
 *   earlier line left in the buffer: the engine reuses one srcline buffer for every line, and so does this port.
 *   Before the first line the engine's buffer holds whatever was on the stack; the port's holds zeros.
 * - DESCRIPTION operands are strcat()'d onto desc[128] (a line with no command inside a description adds its
 *   operand and a newline). keywords starts 136 bytes after desc, so a description of 136 characters or more runs
 *   on over it: a long description after the KEYWORDS line replaces its value. The port keeps tMissionInfo's
 *   layout in a byte array, with room for a description that runs past its end.
 */
export function readMsnKeywords(text: string): string {
  const srcline = new Uint8Array(MSN_LINE_SIZE);
  // Room for the longest description the text can build: each line adds at most its own length and a newline.
  const info = new Uint8Array(MI_KEYWORDS + MAX_KEYWORDLEN + 2 * text.length + 1);
  info[MI_MULTI] = 1;
  info[MI_SINGLE] = 1;
  // strcat(msn->desc, s) appends at descEnd, the end of the C string at desc. It is kept between appends so a long
  // description is not rescanned for every line; a write at or before it makes it unknown (-1) until the next append.
  let descEnd = MI_DESC;
  const strcatDesc = (s: string) => {
    if (descEnd < 0) for (descEnd = MI_DESC; info[descEnd] !== 0; ) descEnd++;
    info.set(Buffer.from(s, "latin1"), descEnd);
    descEnd += s.length;
    info[descEnd] = 0;
  };
  const put = (at: number, bytes: ArrayLike<number>) => {
    info.set(bytes, at);
    if (descEnd >= at) descEnd = -1;
  };
  let indesc = false;
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (line.length === 0) continue;
    const kept = Math.min(line.length, MSN_LINE_SIZE - 1);
    srcline.set(Buffer.from(line.slice(0, kept), "latin1"));
    srcline[kept] = 0;
    // strtok(srcline, " \t"): skip leading spaces and tabs, then end the token at the next one.
    let i = 0;
    while (srcline[i] === 0x20 || srcline[i] === 0x09) i++;
    while (srcline[i] !== 0 && srcline[i] !== 0x20 && srcline[i] !== 0x09) i++;
    srcline[i] = 0;
    const command = cleanupStr(cString(srcline, 0), MSN_COMMAND_SIZE);
    const operand = cleanupStr(cString(srcline, command.length + 1), MSN_OPERAND_SIZE);
    const verb = upperAscii(command);
    if (verb && indesc) indesc = false;
    // NAME and AUTHOR fill fields that end before desc; nothing they write reaches keywords.
    if (verb === "NAME" || verb === "AUTHOR") continue;
    if (verb === "MULTI") {
      if (upperAscii(operand) === "NO") put(MI_MULTI, [0]);
    } else if (verb === "SINGLE") {
      if (upperAscii(operand) === "NO") put(MI_SINGLE, [0]);
    } else if (verb === "TRAINER") {
      put(MI_TRAINING, [1]);
    } else if (verb === "DESCRIPTION" || indesc) {
      strcatDesc(operand);
      if (indesc) strcatDesc("\n");
      indesc = true;
    } else if (verb === "NUMLEVELS") {
      const value = Buffer.alloc(4);
      value.writeInt32LE(cAtoi(operand));
      put(MI_NUM_LEVELS, value);
    } else if (verb === "LEVEL") {
      break;
    } else if (verb === "KEYWORDS") {
      // strncpy(msn->keywords, operand, MAX_KEYWORDLEN): the value, then zeros to the end of the field.
      const field = Buffer.alloc(MAX_KEYWORDLEN);
      field.write(operand, "latin1");
      put(MI_KEYWORDS, field);
    }
  }
  return cString(info, MI_KEYWORDS);
}

/** MissionGetKeywords()'s keyword arrays (Mission.cpp): char [NUM_KEYWORDS][KEYWORD_LEN]. */
const NUM_KEYWORDS = 16;
const KEYWORD_LEN = 16;

/**
 * A comma-separated keyword list as MissionGetKeywords() holds it: strtok() on "," (empty pieces skipped, nothing
 * trimmed), at most NUM_KEYWORDS pieces, each strcpy()'d into its row of a char[NUM_KEYWORDS][KEYWORD_LEN] array.
 * A piece of KEYWORD_LEN characters or more runs on into the next row and the next piece overwrites the start of
 * that row, so the long row reads on through it ("GOALS2.GOALPERTEAM,SPEC1" leaves "GOALS2.GOALPERTESPEC1" and
 * "SPEC1"); after the last piece the overflow stays as a row of its own. Past the last row the engine writes outside
 * the array; the port keeps those characters as the row's tail. Returns the non-empty rows in the order the engine's
 * loops visit them.
 */
function keywordRows(list: string): string[] {
  const pieces = list
    .split(",")
    .filter((p) => p !== "")
    .slice(0, NUM_KEYWORDS);
  const size = Math.max(NUM_KEYWORDS * KEYWORD_LEN, ...pieces.map((p, i) => i * KEYWORD_LEN + p.length + 1));
  const mem = new Uint8Array(size);
  pieces.forEach((piece, i) => {
    const bytes = Buffer.from(piece, "latin1");
    mem.set(bytes, i * KEYWORD_LEN);
    mem[i * KEYWORD_LEN + bytes.length] = 0;
  });
  const rows: string[] = [];
  for (let row = 0; row < NUM_KEYWORDS; row++) {
    const kw = cString(mem, row * KEYWORD_LEN);
    if (kw) rows.push(kw);
  }
  return rows;
}

/** The teams a mission supports for one mode's requirement string, or -1 where MissionGetKeywords() refuses it. */
function missionTeams(requirements: string, msnRows: string[], goals: number): number {
  // A mode with no requirements takes every mission, before its keywords are looked at.
  if (requirements === "") return MAX_NET_PLAYERS;
  let goalsNeeded = 0;
  let goalPerTeam = false;
  for (const req of keywordRows(requirements)) {
    if (upperAscii(req.slice(0, 8)) === "MINGOALS") goalsNeeded = cAtoi(req.slice(8));
    else if (upperAscii(req) === "GOALPERTEAM") goalPerTeam = true;
    else if (!msnRows.some((kw) => upperAscii(kw) === upperAscii(req))) return -1;
  }
  const teams = goalPerTeam ? goals : MAX_NET_PLAYERS;
  return teams < goalsNeeded || goals < goalsNeeded ? -1 : teams;
}

/**
 * Per-mode support from a mission's KEYWORDS operand, decided as MissionGetKeywords() (Mission.cpp) decides it.
 * The goal count comes from each keyword that starts with GOALS in any case (strnicmp(GOALSTEXT, kw, 5)), read
 * with atoi(kw + 5), the last one winning: "GOALS2 " and "GOALS 2" give 2, "GOALS" and "GOALSPERTEAM" give 0, and
 * " GOALS2" is no goals keyword. Any other requirement must equal a keyword exactly but for case: " ENTROPY" is
 * not ENTROPY.
 */
export function computeModeSupport(keywords: string): Record<string, ModeSupport> {
  const msnRows = keywordRows(keywords);
  let goals = 0;
  for (const kw of msnRows) {
    if (upperAscii(kw.slice(0, 5)) === "GOALS") goals = cAtoi(kw.slice(5));
  }
  const modes: Record<string, ModeSupport> = {};
  for (const [mode, req] of Object.entries(MODE_REQUIREMENTS)) {
    const teams = missionTeams(req, msnRows, goals);
    modes[mode] = { compatible: teams !== -1, maxTeams: teams === -1 ? 0 : teams };
  }
  return modes;
}

/** Parse one .mn3 file. Never throws — errors land in the `error` field. */
export async function parseMn3(filePath: string): Promise<Mn3Info> {
  const file = path.basename(filePath);
  try {
    const text = await readMsnText(filePath);
    if (text === null) {
      return {
        file,
        name: null,
        numLevels: null,
        levels: [],
        keywords: "",
        multi: false,
        urls: [],
        error: "no .msn file in archive",
        modes: {},
      };
    }

    let name: string | null = null;
    let numLevels: number | null = null;
    let multi = false;
    // LEVEL n opens a level's block; the MINE line after it names the level's file (Mission.cpp LoadMission).
    let level = 0;
    const files = new Map<number, string>();
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      const match = /^(\S+)\s*(.*)$/.exec(trimmed);
      if (!match) continue;
      const token = match[1].toUpperCase();
      const operand = match[2].trim();
      if (token === "NAME") name = operand;
      else if (token === "NUMLEVELS") {
        const n = parseInt(operand, 10);
        if (!Number.isNaN(n)) numLevels = n;
      } else if (token === "MULTI") multi = true;
      else if (token === "LEVEL") {
        const n = parseInt(operand, 10);
        level = Number.isInteger(n) && n > 0 ? n : 0;
      } else if (token === "MINE" && level > 0 && operand) files.set(level, operand);
    }
    const levels = [...files.entries()]
      .filter(([n]) => numLevels === null || n <= numLevels)
      .sort(([a], [b]) => a - b)
      .map(([number, file]) => ({ number, file }));

    const keywords = readMsnKeywords(text);
    return {
      file,
      name,
      numLevels,
      levels,
      keywords,
      multi,
      urls: readMsnUrls(text),
      modes: computeModeSupport(keywords),
    };
  } catch (err) {
    return {
      file,
      name: null,
      numLevels: null,
      levels: [],
      keywords: "",
      multi: false,
      urls: [],
      error: err instanceof Error ? err.message : "failed to parse",
      modes: {},
    };
  }
}

interface CacheEntry {
  mtimeMs: number;
  size: number;
  info: Mn3Info;
}

const cache = new Map<string, CacheEntry>();

/** Parse with an mtime+size cache keyed by absolute path. */
export async function parseMn3Cached(filePath: string): Promise<Mn3Info> {
  const abs = path.resolve(filePath);
  let stat;
  try {
    stat = await fs.stat(abs);
  } catch (err) {
    cache.delete(abs);
    return {
      file: path.basename(abs),
      name: null,
      numLevels: null,
      levels: [],
      keywords: "",
      multi: false,
      urls: [],
      error: err instanceof Error ? err.message : "stat failed",
      modes: {},
    };
  }
  const cached = cache.get(abs);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.info;
  }
  const info = await parseMn3(abs);
  cache.set(abs, { mtimeMs: stat.mtimeMs, size: stat.size, info });
  return info;
}

/** Scan a missions directory, returning details for every .mn3 (sorted by filename). */
export async function scanMissionsDir(missionsDir: string): Promise<Mn3Info[]> {
  const entries = await fs.readdir(missionsDir);
  const mn3Files = entries.filter((f) => f.toLowerCase().endsWith(".mn3")).sort();
  return Promise.all(mn3Files.map((f) => parseMn3Cached(path.join(missionsDir, f))));
}

/** A mission's levels as a playlist uses them: the NUMLEVELS count and the level files by number. */
export interface MissionLevels {
  numLevels: number | null;
  levels: MissionLevel[];
}

/** The levels of `<gamePath>/missions/<missionName>`, or null when the mission cannot be read. */
export async function readMissionLevels(gamePath: string, missionName: string): Promise<MissionLevels | null> {
  const info = await parseMn3Cached(path.join(gamePath, "missions", path.basename(missionName)));
  if (info.error) return null;
  return { numLevels: info.numLevels, levels: info.levels };
}
