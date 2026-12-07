import type { MissionLevels } from "../gamefiles/Mn3Scanner.js";

/**
 * The levels a playlist entry plays: from `startingLevel` (absent: level 1) to `endLevel` inclusive (absent: the
 * mission's last level). One level is startingLevel == endLevel.
 */
export interface EntryLevels {
  startingLevel?: number;
  endLevel?: number;
}

/** How many levels a mission has, from its scan: NUMLEVELS, else the highest level listed; null when not known. */
export function levelCountOf(info: MissionLevels | null | undefined): number | null {
  if (!info) return null;
  if (info.numLevels !== null && info.numLevels > 0) return info.numLevels;
  const highest = info.levels.reduce((n, l) => Math.max(n, l.number), 0);
  return highest > 0 ? highest : null;
}

/** The entry's first level, within the mission's `count` levels when known. */
export function firstLevelOf(entry: EntryLevels, count: number | null): number {
  const first = entry.startingLevel ?? 1;
  return count !== null ? Math.min(first, count) : first;
}

/** The entry's last level, within the mission's `count` levels when known; null when neither is known. */
export function lastLevelOf(entry: EntryLevels, count: number | null): number | null {
  const last = entry.endLevel ?? count;
  if (last === null) return null;
  const capped = count !== null ? Math.min(last, count) : last;
  return Math.max(capped, firstLevelOf(entry, count));
}

const isLevel = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 1;

/**
 * An entry's levels from untrusted input: whole numbers from 1, an end before the start raised to the start, both
 * kept within the mission's `count` levels when known. A value that is not a level is dropped (absent).
 */
export function sanitizeEntryLevels(raw: { startingLevel?: unknown; endLevel?: unknown }, count: number | null = null): EntryLevels {
  let start = isLevel(raw.startingLevel) ? raw.startingLevel : undefined;
  let end = isLevel(raw.endLevel) ? raw.endLevel : undefined;
  if (count !== null) {
    if (start !== undefined) start = Math.min(start, count);
    if (end !== undefined) end = Math.min(end, count);
  }
  if (end !== undefined && end < (start ?? 1)) end = start ?? 1;
  return {
    ...(start !== undefined ? { startingLevel: start } : {}),
    ...(end !== undefined ? { endLevel: end } : {}),
  };
}
