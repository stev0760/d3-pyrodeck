import { describe, it, expect } from "vitest";
import { firstLevelOf, lastLevelOf, levelCountOf, sanitizeEntryLevels } from "./entryLevels.js";

describe("entry levels", () => {
  it("counts a mission's levels from NUMLEVELS, else the highest level listed", () => {
    expect(levelCountOf({ numLevels: 6, levels: [] })).toBe(6);
    expect(levelCountOf({ numLevels: null, levels: [{ number: 1, file: "a" }, { number: 3, file: "c" }] })).toBe(3);
    expect(levelCountOf({ numLevels: null, levels: [] })).toBeNull();
    expect(levelCountOf(null)).toBeNull();
  });

  it("an entry plays from its first level (1 when absent) to its last (the mission's when absent)", () => {
    expect(firstLevelOf({}, 6)).toBe(1);
    expect(firstLevelOf({ startingLevel: 3 }, 6)).toBe(3);
    expect(firstLevelOf({ startingLevel: 9 }, 6)).toBe(6);
    expect(firstLevelOf({ startingLevel: 9 }, null)).toBe(9);
    expect(lastLevelOf({}, 6)).toBe(6);
    expect(lastLevelOf({}, null)).toBeNull();
    expect(lastLevelOf({ startingLevel: 3, endLevel: 3 }, 6)).toBe(3);
    expect(lastLevelOf({ startingLevel: 2, endLevel: 4 }, null)).toBe(4);
    expect(lastLevelOf({ startingLevel: 2, endLevel: 9 }, 6)).toBe(6);
    expect(lastLevelOf({ startingLevel: 5, endLevel: 2 }, 6)).toBe(5);
  });

  it("keeps whole levels from 1, an end not before the start, within the mission when its levels are known", () => {
    expect(sanitizeEntryLevels({})).toEqual({});
    expect(sanitizeEntryLevels({ startingLevel: 3, endLevel: 5 })).toEqual({ startingLevel: 3, endLevel: 5 });
    expect(sanitizeEntryLevels({ startingLevel: 0, endLevel: 2.5 })).toEqual({});
    expect(sanitizeEntryLevels({ startingLevel: "3", endLevel: -1 })).toEqual({});
    expect(sanitizeEntryLevels({ startingLevel: 4, endLevel: 2 })).toEqual({ startingLevel: 4, endLevel: 4 });
    expect(sanitizeEntryLevels({ endLevel: 2 })).toEqual({ endLevel: 2 });
    expect(sanitizeEntryLevels({ startingLevel: 8, endLevel: 9 }, 6)).toEqual({ startingLevel: 6, endLevel: 6 });
    expect(sanitizeEntryLevels({ startingLevel: 2, endLevel: 9 }, 6)).toEqual({ startingLevel: 2, endLevel: 6 });
  });
});
