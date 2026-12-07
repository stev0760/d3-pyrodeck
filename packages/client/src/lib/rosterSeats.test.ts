import { describe, expect, it } from "vitest";
import { seatAdvice } from "./rosterSeats";

describe("seatAdvice", () => {
  it("explains a 1v1 server that makes its bot leave when a player joins", () => {
    const a = seatAdvice({ maxPlayers: 3, botCount: 1, targetPlayers: 0, reservedSlots: 1 });
    expect(a.breakdown).toBe("Seats: MaxPlayers 3 = 1 for the server + 1 kept free + 1 for bots and players.");
    expect(a.warnings).toEqual([
      "The first player to join makes a bot leave. To play against 1 bot, set MaxPlayers to 4.",
    ]);
  });

  it("has no warning when a player can join beside the bot", () => {
    const a = seatAdvice({ maxPlayers: 4, botCount: 1, targetPlayers: 0, reservedSlots: 1 });
    expect(a.breakdown).toBe("Seats: MaxPlayers 4 = 1 for the server + 1 kept free + 2 for bots and players.");
    expect(a.warnings).toEqual([]);
  });

  it("sizes the advice for the bots the roster asks for, not the ones that fit", () => {
    const a = seatAdvice({ maxPlayers: 3, botCount: 3, targetPlayers: 0, reservedSlots: 1 });
    expect(a.warnings).toEqual([
      "Only 1 can join at start: MaxPlayers 3 keeps 1 seat free for players.",
      "The first player to join makes a bot leave. To play against 3 bots, set MaxPlayers to 6.",
    ]);
  });

  it("says when MaxPlayers leaves no seat for bots", () => {
    const a = seatAdvice({ maxPlayers: 2, botCount: 0, targetPlayers: 0, reservedSlots: 1 });
    expect(a.breakdown).toBe("Seats: MaxPlayers 2 leaves no seat for bots: 1 for the server + 1 kept free.");
    expect(a.warnings).toEqual([]);
  });

  it("does not warn about a bot leaving when the population manager is meant to replace bots", () => {
    const a = seatAdvice({ maxPlayers: 4, botCount: 2, targetPlayers: 2, reservedSlots: 1 });
    expect(a.warnings).toEqual([]);
  });

  it("warns that a target of 1 never leaves a bot to play against", () => {
    const a = seatAdvice({ maxPlayers: 3, botCount: 1, targetPlayers: 1, reservedSlots: 1 });
    expect(a.warnings).toEqual([
      "A target of 1 means a joining player replaces the bot, so no one plays against it. To play against 1 bot, set the target to 2.",
    ]);
  });

  it("keeps the too-small warning for a target", () => {
    const a = seatAdvice({ maxPlayers: 6, botCount: 6, targetPlayers: 6, reservedSlots: 1 });
    expect(a.warnings).toEqual([
      "Only 4 can join at start: MaxPlayers 6 keeps 1 seat free for players.",
      "MaxPlayers 6 is too small for a target of 6 with 1 reserved seat: set it to at least 8 in Server Config.",
    ]);
  });

  it("counts a reserve below 1 as 1, as the server does", () => {
    const a = seatAdvice({ maxPlayers: 4, botCount: 1, targetPlayers: 0, reservedSlots: 0 });
    expect(a.breakdown).toBe("Seats: MaxPlayers 4 = 1 for the server + 1 kept free + 2 for bots and players.");
  });
});
