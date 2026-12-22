import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { computeModeSupport, parseMn3, readMissionLevels, readMsnKeywords } from "./Mn3Scanner.js";
import { buildHog, buildMissionFile, FURY_LEVELS } from "./testing/missionFile.js";

const RM_TEMP = { recursive: true, force: true, maxRetries: 10, retryDelay: 20 } as const;

describe("Mn3Scanner: the mission's levels", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "mn3-levels-"));
    await fs.mkdir(path.join(dir, "missions"));
  });

  afterEach(async () => {
    await fs.rm(dir, RM_TEMP);
  });

  it("lists each LEVEL / MINE pair by number", async () => {
    const file = path.join(dir, "missions", "fury.mn3");
    await fs.writeFile(file, buildMissionFile("Fury", FURY_LEVELS));
    const info = await parseMn3(file);
    expect(info.numLevels).toBe(6);
    expect(info.levels).toEqual(FURY_LEVELS.map((file, i) => ({ number: i + 1, file })));
  });

  it("takes the levels in number order, keeps the MINE of the LEVEL before it, and drops levels past NUMLEVELS", async () => {
    const file = path.join(dir, "missions", "odd.mn3");
    const msn = ["NAME Odd", "NUMLEVELS 2", "LEVEL 2", "MINE second.d3l", "LEVEL 1", "INTROMOVIE x.mve", "MINE first.d3l", "LEVEL 3", "MINE third.d3l", ""];
    await fs.writeFile(file, buildHog([{ name: "odd.msn", data: Buffer.from(msn.join("\n"), "latin1") }]));
    const info = await parseMn3(file);
    expect(info.levels).toEqual([
      { number: 1, file: "first.d3l" },
      { number: 2, file: "second.d3l" },
    ]);
  });

  it("reads a mission's levels for a playlist, or null when the mission cannot be read", async () => {
    await fs.writeFile(path.join(dir, "missions", "fury.mn3"), buildMissionFile("Fury", FURY_LEVELS));
    await fs.writeFile(path.join(dir, "missions", "broken.mn3"), "not a mission");
    expect(await readMissionLevels(dir, "fury.mn3")).toMatchObject({ numLevels: 6, levels: { length: 6 } });
    expect((await readMissionLevels(dir, "fury.mn3"))?.levels[2]).toEqual({ number: 3, file: "InfernalBolt.d3l" });
    expect(await readMissionLevels(dir, "broken.mn3")).toBeNull();
    expect(await readMissionLevels(dir, "missing.mn3")).toBeNull();
  });
});

/** The modes a mission's keyword string allows, each with the team count the engine gives it. */
function allowed(keywords: string): Record<string, number> {
  return Object.fromEntries(
    Object.entries(computeModeSupport(keywords))
      .filter(([, m]) => m.compatible)
      .map(([mode, m]) => [mode, m.maxTeams]),
  );
}

/** The modes with no requirement, which take every mission. */
const ANY = { anarchy: 32, teamanarchy: 32, hyperanarchy: 32 };

describe("computeModeSupport: the engine's keyword match (MissionGetKeywords)", () => {
  it("allows only the modes with no requirement when there are no keywords", () => {
    expect(allowed("")).toEqual(ANY);
    expect(allowed("multiplayer,descent3")).toEqual(ANY);
  });

  it.each([
    ["GOALS2,GOALPERTEAM", { ctf: 2, hoard: 32 }],
    ["GOALS4,GOALPERTEAM", { ctf: 4, hoard: 32 }],
    ["GOALS1", { hoard: 32 }],
    ["GOALS2,GOALPERTEAM,SPEC1", { ctf: 2, hoard: 32, monsterball: 2 }],
    ["ENTROPY", { entropy: 32 }],
    ["COOP", { coop: 32, roboanarchy: 32 }],
    ["goals2,goalperteam,entropy", { ctf: 2, hoard: 32, entropy: 32 }],
  ])("reads the plain list %j", (keywords, modes) => {
    expect(allowed(keywords)).toEqual({ ...ANY, ...modes });
  });

  // Keyword strings a trimming, whole-keyword parser reads differently from the engine.
  it.each([
    ["a later keyword that starts with GOALS resets the goal count", "GOALS2,GOALSPERTEAM", {}],
    ["a keyword after a comma and a space does not match", "GOALS2, GOALPERTEAM, ENTROPY", { ctf: 2, hoard: 32 }],
    [
      "a goals keyword after a comma and a space is no goals keyword",
      "COOP, GOALS4, GOALPERTEAM, SPEC1",
      { coop: 32, roboanarchy: 32 },
    ],
    [
      "keywords separated by spaces are one keyword, counted by its leading GOALS",
      "goals2 goalperteam coop",
      { ctf: 2, hoard: 32 },
    ],
    ["the goal number ends at the first character that is not a digit", "GOALS2 GOALPERTEAM", { ctf: 2, hoard: 32 }],
    ["a period ends the goal number too", "GOALS2.GOALPERTEAM", { ctf: 2, hoard: 32 }],
    ["letters straight after the goal number", "goals2goalperteam", { ctf: 2, hoard: 32 }],
    ["letters after the goal number, then a split keyword", "goals4goals,perteam", { ctf: 4, hoard: 32 }],
    [
      "a long first keyword does not hide the next one",
      "GOALS2.GOALPERTEAM,SPEC1",
      { ctf: 2, hoard: 32, monsterball: 2 },
    ],
  ])("%s (%j)", (_why, keywords, modes) => {
    expect(allowed(keywords)).toEqual({ ...ANY, ...modes });
  });

  it("reads the goal number as atoi() does: spaces before it, a sign, a trailing space; none is 0", () => {
    expect(allowed("GOALS 2,GOALPERTEAM").ctf).toBe(2);
    expect(allowed("GOALS2 ,GOALPERTEAM").ctf).toBe(2);
    expect(allowed("GOALS+3,GOALPERTEAM").ctf).toBe(3);
    expect(allowed("GOALS,GOALPERTEAM")).toEqual(ANY);
  });

  it("lets the last goals keyword win, even one without a number", () => {
    expect(allowed("GOALS2,GOALPERTEAM,GOALS3").ctf).toBe(3);
    expect(allowed("GOALS2,GOALPERTEAM,GOALS")).toEqual(ANY);
  });

  it("refuses every mode with a requirement when the goal count is negative", () => {
    expect(allowed("GOALS-1,COOP,ENTROPY")).toEqual(ANY);
  });

  it("matches other keywords exactly but for case: no trimming", () => {
    expect(allowed("ENTROPY ")).toEqual(ANY);
    expect(allowed(" COOP")).toEqual(ANY);
    expect(allowed("\tCOOP")).toEqual(ANY);
    expect(allowed("Entropy")).toEqual({ ...ANY, entropy: 32 });
  });

  it("skips empty pieces between commas", () => {
    expect(allowed(",GOALS2,,GOALPERTEAM,,ENTROPY,")).toEqual({ ...ANY, ctf: 2, hoard: 32, entropy: 32 });
  });

  it("reads 16 keywords at most", () => {
    const filler = (n: number) => Array.from({ length: n }, (_, i) => `TAG${i}`);
    expect(allowed([...filler(15), "ENTROPY"].join(",")).entropy).toBe(32);
    expect(allowed([...filler(16), "ENTROPY"].join(",")).entropy).toBeUndefined();
    expect(allowed(["GOALPERTEAM", ...filler(14), "GOALS2", "GOALS3"].join(",")).ctf).toBe(2);
  });

  it("lets a keyword of 16 characters or more run into the next one, as the engine's 16-byte rows do", () => {
    // The last keyword's overflow stays behind as a keyword of its own.
    expect(allowed("0123456789abcdefENTROPY").entropy).toBe(32);
    expect(allowed("GOALPERTEAM,0123456789abcdefGOALS3").ctf).toBe(3);
    // A keyword after it overwrites the overflow; the long one then reads on into it.
    expect(allowed("0123456789abcdefENTROPY,COOP")).toEqual({ ...ANY, coop: 32, roboanarchy: 32 });
  });
});

describe("readMsnKeywords: the KEYWORDS line as the engine reads it (GetMissionInfo)", () => {
  const msn = (...lines: string[]) => lines.join("\r\n") + "\r\n";

  it("takes the operand after a tab or several spaces, trimmed at both ends, in any case", () => {
    expect(readMsnKeywords(msn("NAME Test", "KEYWORDS\tGOALS2,GOALPERTEAM", "LEVEL 1"))).toBe("GOALS2,GOALPERTEAM");
    expect(readMsnKeywords(msn("KEYWORDS    GOALS2, ENTROPY  \t"))).toBe("GOALS2, ENTROPY");
    expect(readMsnKeywords(msn("keywords COOP"))).toBe("COOP");
  });

  it("is empty when there is no KEYWORDS line", () => {
    expect(readMsnKeywords(msn("NAME Test", "NUMLEVELS 1", "LEVEL 1", "MINE test.d3l"))).toBe("");
  });

  it("ends a line at CR LF, LF or a bare CR", () => {
    expect(readMsnKeywords("NAME A\nKEYWORDS COOP\nLEVEL 1\n")).toBe("COOP");
    expect(readMsnKeywords("NAME A\rKEYWORDS COOP\rLEVEL 1\r")).toBe("COOP");
  });

  it("takes the last KEYWORDS line before the first LEVEL line and none after it", () => {
    expect(readMsnKeywords(msn("KEYWORDS COOP", "KEYWORDS ENTROPY", "LEVEL 1", "KEYWORDS GOALS2"))).toBe("ENTROPY");
    expect(readMsnKeywords(msn("LEVEL 1", "MINE test.d3l", "KEYWORDS COOP"))).toBe("");
  });

  it("reads an indented KEYWORDS line from inside the command, as the engine's operand offset does", () => {
    expect(readMsnKeywords(msn("  KEYWORDS GOALS2,GOALPERTEAM"))).toBe("S");
    expect(readMsnKeywords(msn(" KEYWORDS COOP"))).toBe("");
  });

  it("keeps 95 characters of the operand and 127 of the line", () => {
    expect(readMsnKeywords(msn(`KEYWORDS ${"A".repeat(91)},COOP`))).toBe(`${"A".repeat(91)},COO`);
    expect(readMsnKeywords(msn(`KEYWORDS${" ".repeat(118)}COOP`))).toBe("C");
  });

  it("reads past the end of a bare KEYWORDS line, into what an earlier line left in the buffer", () => {
    expect(readMsnKeywords(msn("NAME     ENTROPY", "KEYWORDS"))).toBe("ENTROPY");
    expect(readMsnKeywords(msn("KEYWORDS\t"))).toBe("");
  });

  it("lets a description of 136 characters or more run on over the keywords read before it", () => {
    const desc = ["DESCRIPTION " + "a".repeat(90), "DESCRIPTION " + "b".repeat(50)];
    expect(readMsnKeywords(msn("KEYWORDS GOALS2,GOALPERTEAM", ...desc))).toBe("bbbb");
    expect(readMsnKeywords(msn(...desc, "KEYWORDS GOALS2,GOALPERTEAM"))).toBe("GOALS2,GOALPERTEAM");
    // A line with no command inside a description adds a newline.
    expect(readMsnKeywords(msn("KEYWORDS COOP", "DESCRIPTION x", ...Array(135).fill(" ")))).toBe("");
    expect(readMsnKeywords(msn("KEYWORDS COOP", "DESCRIPTION x", ...Array(134).fill(" ")))).toBe("COOP");
  });
});

describe("Mn3Scanner: the mission's .msn and modes", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "mn3-modes-"));
  });

  afterEach(async () => {
    await fs.rm(dir, RM_TEMP);
  });

  const msnFile = (name: string, keywords: string) => ({
    name,
    data: Buffer.from(
      `NAME\t\tTest\r\nNUMLEVELS\t1\r\nKEYWORDS\t${keywords}\r\nLEVEL\t\t1\r\nMINE\t\ttest.d3l\r\n`,
      "latin1",
    ),
  });

  it("reads the .msn named after the mission file, else the first .msn", async () => {
    const hog = buildHog([msnFile("other.msn", "ENTROPY"), msnFile("Wanted.msn", "COOP")]);
    await fs.writeFile(path.join(dir, "wanted.mn3"), hog);
    await fs.writeFile(path.join(dir, "third.mn3"), hog);
    expect((await parseMn3(path.join(dir, "wanted.mn3"))).keywords).toBe("COOP");
    expect((await parseMn3(path.join(dir, "third.mn3"))).keywords).toBe("ENTROPY");
  });

  it("judges the modes from the keywords as the engine reads them", async () => {
    const file = path.join(dir, "spaced.mn3");
    await fs.writeFile(file, buildHog([msnFile("spaced.msn", "GOALS2, GOALPERTEAM, ENTROPY")]));
    const info = await parseMn3(file);
    expect(info.keywords).toBe("GOALS2, GOALPERTEAM, ENTROPY");
    expect(info.modes.ctf).toEqual({ compatible: true, maxTeams: 2 });
    expect(info.modes.entropy).toEqual({ compatible: false, maxTeams: 0 });
  });
});
