import { describe, it, expect } from "vitest";
import { chooseFirstLevel, chooseLastLevel, entryLevelsLabel, levelName, parseLevelInput } from "./entryLevels.ts";

const FURY = ["TheCore.d3l", "HalfPipe.d3l", "InfernalBolt.d3l", "Insomniac.d3l", "Taurus.d3l", "Paranoia.d3l"].map(
  (file, i) => ({ number: i + 1, file }),
);

describe("entry levels", () => {
  it("names a level by its file", () => {
    expect(levelName("TheCore.d3l")).toBe("TheCore");
    expect(levelName("odd.D3L")).toBe("odd");
  });

  it("says what an entry plays, with level names when the mission's list is known", () => {
    expect(entryLevelsLabel({}, FURY)).toBe("All levels");
    expect(entryLevelsLabel({ startingLevel: 3, endLevel: 3 }, FURY)).toBe("Level 3 InfernalBolt");
    expect(entryLevelsLabel({ startingLevel: 2, endLevel: 4 }, FURY)).toBe("Levels 2 HalfPipe to 4 Insomniac");
    expect(entryLevelsLabel({ startingLevel: 5 }, FURY)).toBe("Levels 5 Taurus to the end");
    expect(entryLevelsLabel({ endLevel: 2 })).toBe("Levels 1 to 2");
    expect(entryLevelsLabel({ startingLevel: 3, endLevel: 3 }, null)).toBe("Level 3");
  });

  it("picking a first level: one level after All levels; a range or 'to the end' kept when it still fits", () => {
    expect(chooseFirstLevel({}, 3)).toEqual({ startingLevel: 3, endLevel: 3 });
    expect(chooseFirstLevel({ startingLevel: 2, endLevel: 5 }, 3)).toEqual({ startingLevel: 3, endLevel: 5 });
    expect(chooseFirstLevel({ startingLevel: 2, endLevel: 3 }, 5)).toEqual({ startingLevel: 5, endLevel: 5 });
    expect(chooseFirstLevel({ startingLevel: 2 }, 4)).toEqual({ startingLevel: 4, endLevel: undefined });
    expect(chooseFirstLevel({ startingLevel: 2, endLevel: 4 }, undefined)).toEqual({ startingLevel: undefined, endLevel: undefined });
  });

  it("picking a last level: never before the first; none is to the end", () => {
    expect(chooseLastLevel({ startingLevel: 2, endLevel: 2 }, 4)).toEqual({ startingLevel: 2, endLevel: 4 });
    expect(chooseLastLevel({ startingLevel: 4, endLevel: 4 }, 2)).toEqual({ startingLevel: 4, endLevel: 4 });
    expect(chooseLastLevel({ startingLevel: 2, endLevel: 4 }, undefined)).toEqual({ startingLevel: 2, endLevel: undefined });
    expect(chooseLastLevel({}, 3)).toEqual({ startingLevel: 1, endLevel: 3 });
  });

  it("reads a typed level as a whole number from 1", () => {
    expect(parseLevelInput("3")).toBe(3);
    expect(parseLevelInput(" 12 ")).toBe(12);
    expect(parseLevelInput("")).toBeUndefined();
    expect(parseLevelInput("0")).toBeUndefined();
    expect(parseLevelInput("2.5")).toBeUndefined();
    expect(parseLevelInput("x")).toBeUndefined();
  });
});
