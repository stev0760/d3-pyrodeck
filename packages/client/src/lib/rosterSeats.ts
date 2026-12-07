/**
 * Seat arithmetic for the roster editor, as the Matcen server counts seats: the server's own slot takes one,
 * BotReservedSlots stay free for humans, and the rest hold bots and players. A human who takes the last free seat
 * makes a bot leave so the seat is free again.
 */
export interface SeatInput {
  maxPlayers: number;
  /** BotCount: bots that join at launch. */
  botCount: number;
  /** BotTargetPlayers: humans plus bots the population manager keeps; 0 = manager off. */
  targetPlayers: number;
  /** BotReservedSlots: seats always left free for humans. */
  reservedSlots: number;
}

export interface SeatAdvice {
  /** One line that splits MaxPlayers into its parts. */
  breakdown: string;
  warnings: string[];
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function seatAdvice({ maxPlayers, botCount, targetPlayers, reservedSlots }: SeatInput): SeatAdvice {
  const reserve = Math.max(1, reservedSlots);
  const shared = Math.max(0, maxPlayers - 1 - reserve);
  const warnings: string[] = [];

  const breakdown =
    shared > 0
      ? `Seats: MaxPlayers ${maxPlayers} = 1 for the server + ${reserve} kept free + ${shared} for bots and players.`
      : `Seats: MaxPlayers ${maxPlayers} leaves no seat for bots: 1 for the server + ${reserve} kept free.`;

  if (botCount > shared) {
    warnings.push(
      `Only ${shared} can join at start: MaxPlayers ${maxPlayers} keeps ${plural(reserve, "seat")} free for players.`,
    );
  }

  if (targetPlayers > 0) {
    if (maxPlayers < targetPlayers + reserve + 1) {
      warnings.push(
        `MaxPlayers ${maxPlayers} is too small for a target of ${targetPlayers} with ${plural(reserve, "reserved seat")}: set it to at least ${targetPlayers + reserve + 1} in Server Config.`,
      );
    }
    if (targetPlayers === 1) {
      warnings.push(
        "A target of 1 means a joining player replaces the bot, so no one plays against it. To play against 1 bot, set the target to 2.",
      );
    }
  } else {
    // A fixed roster: when the bots take every shared seat, the first player to join takes the free seat and a
    // bot leaves to free it again.
    const bots = Math.min(botCount, shared);
    if (bots > 0 && bots >= shared) {
      warnings.push(
        `The first player to join makes a bot leave. To play against ${plural(botCount, "bot")}, set MaxPlayers to ${botCount + 1 + reserve + 1}.`,
      );
    }
  }

  return { breakdown, warnings };
}
