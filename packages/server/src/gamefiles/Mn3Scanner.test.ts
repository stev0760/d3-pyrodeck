import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseMn3, readMissionLevels } from "./Mn3Scanner.js";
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
