/**
 * The levels a playlist entry plays (server: launcher/entryLevels.ts): from startingLevel (absent: level 1) to
 * endLevel inclusive (absent: the mission's last). Both absent is "All levels"; equal is one level.
 */

/** One level of a mission, from the server's .mn3 scan (Mn3Scanner). */
export interface MissionLevel {
  number: number;
  file: string;
}

export interface EntryLevels {
  startingLevel?: number;
  endLevel?: number;
}

/** A level as players know it: its file without ".d3l". */
export function levelName(file: string): string {
  return file.replace(/\.d3l$/i, "");
}

function named(n: number, levels?: readonly MissionLevel[] | null): string {
  const file = levels?.find((l) => l.number === n)?.file;
  return file ? `${n} ${levelName(file)}` : String(n);
}

/** What an entry plays, in words: "All levels", "Level 3 InfernalBolt", "Levels 2 HalfPipe to 4 Insomniac", "Levels 5 Taurus to the end". */
export function entryLevelsLabel(e: EntryLevels, levels?: readonly MissionLevel[] | null): string {
  if (e.startingLevel === undefined && e.endLevel === undefined) return "All levels";
  const first = e.startingLevel ?? 1;
  if (e.endLevel === undefined) return `Levels ${named(first, levels)} to the end`;
  if (e.endLevel <= first) return `Level ${named(first, levels)}`;
  return `Levels ${named(first, levels)} to ${named(e.endLevel, levels)}`;
}

/**
 * The first-level choice: none is "All levels". A level picked after "All levels" plays that level only; otherwise
 * the last level is kept when it is not before the new first ("to the end" stays), else it becomes the first.
 */
export function chooseFirstLevel(e: EntryLevels, first: number | undefined): EntryLevels {
  if (first === undefined) return { startingLevel: undefined, endLevel: undefined };
  if (e.startingLevel === undefined && e.endLevel === undefined) return { startingLevel: first, endLevel: first };
  if (e.endLevel === undefined) return { startingLevel: first, endLevel: undefined };
  return { startingLevel: first, endLevel: Math.max(e.endLevel, first) };
}

/** The last-level choice: none is "to the end" (the mission's last level). Never before the first. */
export function chooseLastLevel(e: EntryLevels, last: number | undefined): EntryLevels {
  const first = e.startingLevel ?? 1;
  return { startingLevel: first, endLevel: last === undefined ? undefined : Math.max(last, first) };
}

/** A level typed as a number: a whole number from 1, else none. */
export function parseLevelInput(text: string): number | undefined {
  const n = Number(text.trim());
  return text.trim() !== "" && Number.isInteger(n) && n >= 1 ? n : undefined;
}
