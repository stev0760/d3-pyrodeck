/**
 * Unsolicited remote-console lines that say who joined, who left, who said
 * what, and which level is loading.
 *
 * Everything here reaches the console through PrintDedicatedMessage
 * (Descent3/dedicated_server.cpp), which writes to stdout and to every
 * logged-in console connection. A HUD message on a dedicated server is printed
 * as "*<text>" (AddLineToHUDMessages, Descent3/hudmessage.cpp:425). Texts
 * marked TXT_* come from the game's string tables; the strings below are the
 * ones a Matcen 0.9.16 server printed (verified 2026-10-07).
 *
 *   join   "*<name> has joined the Anarchy"     netgames/anarchy (also Robo-Anarchy)
 *          "*<name> has joined CTF"             netgames/ctf
 *          "*<name> has joined the Hyper Anarchy!"
 *          "*<name> has joined the Hoard"
 *          "*<name> has joined the game"        Co-op
 *          "*<name> has joined the <team> Team" Team Anarchy
 *          "*<name> Has Joined The <team> Team" Monsterball, Entropy
 *          Printed by the game DLL's OnClientPlayerEntersGame for every player
 *          entering a level, so it repeats for each player at every level.
 *   leave  "*<name> has left the game"   MultiDoLeaveGame, Descent3/multi.cpp:3635
 *          "*<name> disconnected!"       MultiDisconnectPlayer, Descent3/multi_server.cpp:1108
 *                                        (time-outs, $kick, $ban)
 *   kick   "*Kicking <name> from game"   $kick (DTXT_KICKMSG, netgames/dmfc/dmfcinputcommand.cpp:353)
 *          "*Banning <name> from game"   $ban (DTXT_BANMSG, dmfcinputcommand.cpp:379)
 *          A human's "disconnected!" follows; a bot is removed with no other line
 *          (MultiDisconnectPlayer hands bots to BotRemove, multi_server.cpp:1088).
 *   bots   "Bot '<name>' added in slot <n> (ship=..., team=<t>)"  $addbot, dedicated_server.cpp:905
 *          "  Bot '<name>' spawned (ship=..., slot=<n>)"         roster load, bot.cpp:9983
 *          "Removing bot '<name>' from slot <n>"                 $removebot, dedicated_server.cpp:918
 *          "All bots removed"                                    $removebots, dedicated_server.cpp:930
 *          A removed bot prints no "has left" line (BotRemove, bot.cpp:9115).
 *          "*<name> left to make room for a player."      bot population yields a seat
 *          "*<name> left to keep the game at <n> players." bot population target
 *                                        (PopRemoveOne/PopAnnounce, Descent3/bot_population.cpp:312-342;
 *                                        Matcen 0.10, a server message, so a HUD line)
 *   chat   "*<name> says: <text>"  TXT_HUDSAY (stringtable.h:148). A client builds this
 *          text itself (SendHUDChatText, hudmessage.cpp:828) and the server prints it
 *          as received (MultiDoMessageToServer, multi.cpp:4993), so the name is the
 *          sender's own claim. Team and private chat do not reach the console.
 *   level  "Opening level '<file>'..."  TXT_DS_OPENLEVEL, Descent3/LoadLevel.cpp:3688
 *
 * Some messages end without a newline, so the next one is glued to them:
 * "Ending level." (multi.cpp:3548), "Opening level '<file>'..." and the
 * level-load progress ("...level 2 99 Percent Complete"), which runs to
 * thousands of characters on one line and is followed by the first player
 * re-entering: "...100 Percent Complete*Bob has joined the Anarchy".
 * parseConsoleLines splits a line at those points first. The progress erases
 * itself with backspaces before each update (LoadLevelProgress,
 * Descent3/Mission.cpp:1401-1403), so a part can start with a run of them.
 *
 * The dedicated server's own player is "-Server-" (TXT_DS_SERVERNAME,
 * dedicated_server.cpp:301); its `say` lines are not player chat.
 */

export const SERVER_CALLSIGN = "-Server-";

export type ConsoleLine =
  | { kind: "join"; name: string }
  | { kind: "leave"; name: string; how: "left" | "dropped" }
  | { kind: "bot-added"; name: string; slot: number }
  | { kind: "bot-removed"; name: string; slot: number }
  | { kind: "bots-cleared" }
  | { kind: "bot-yielded"; name: string }
  | { kind: "removed"; name: string; how: "kicked" | "banned" }
  | { kind: "chat"; name: string; text: string }
  | { kind: "level"; level: string };

/** Bot callsigns carry an engine-added "[BOT]" tag ("Viper[BOT]"; "[BOT] Viper" before Matcen 0.9.9). */
export function isBotName(name: string): boolean {
  return /\[BOT\]$/.test(name) || /^\[BOT\] /.test(name);
}

const JOIN_TAIL = "(?:CTF|the Anarchy|the Hyper Anarchy!|the Hoard|the game|[Tt]he .+ Team)";
// Names may be empty or blank (a modified client), hence (.*).
const JOIN_RE = new RegExp(`^\\*(.*) (?:has joined|Has Joined) ${JOIN_TAIL}$`);
const LEFT_RE = /^\*(.*) has left the game!?$/;
const DROPPED_RE = /^\*(.*) disconnected!$/;
const CHAT_RE = /^\*(.*?) says: (.*)$/;
const REMOVED_RE = /^\*(Kicking|Banning) (.*) from game$/;
const YIELDED_RE = /^\*(.+) left to (?:make room for a player|keep the game at \d+ players)\.$/;
const BOT_ADDED_RE = /^Bot '(.+)' added in slot (\d+) \(/;
const BOT_SPAWNED_RE = /^\s*Bot '(.+)' spawned \(.*slot=(\d+)\)$/;
const BOT_REMOVED_RE = /^Removing bot '(.+)' from slot (\d+)$/;
const OPENING_RE = /Opening level '([^']+)'/;

/**
 * Classify one console line (CR/LF already removed). Returns null for lines
 * that are none of the above, including command echoes ("[127.0.0.1] ...")
 * and command replies.
 */
export function parseConsoleLine(rawLine: string): ConsoleLine | null {
  // "Ending level." is printed without a newline, so the next line can follow
  // it on the same line (see PlaylistManager).
  // Trim only line ends and leading space and backspaces: a blank callsign's
  // join line is "*   has joined ...".
  let line = rawLine.replace(/^[\s\b]+/, "").replace(/[\r\n]+$/, "").replace(/^(?:Ending level\.)+/, "");
  if (!line) return null;

  if (line.startsWith("*")) {
    // Chat first: a chat line's text must never read as a join or a leave.
    const chat = CHAT_RE.exec(line);
    if (chat) return { kind: "chat", name: chat[1], text: chat[2] };
    const join = JOIN_RE.exec(line);
    if (join) return { kind: "join", name: join[1] };
    const left = LEFT_RE.exec(line);
    if (left) return { kind: "leave", name: left[1], how: "left" };
    const dropped = DROPPED_RE.exec(line);
    if (dropped) return { kind: "leave", name: dropped[1], how: "dropped" };
    const removed = REMOVED_RE.exec(line);
    if (removed) return { kind: "removed", name: removed[2], how: removed[1] === "Kicking" ? "kicked" : "banned" };
    const yielded = YIELDED_RE.exec(line);
    if (yielded && isBotName(yielded[1])) return { kind: "bot-yielded", name: yielded[1] };
    return null;
  }

  const opening = OPENING_RE.exec(line);
  if (opening) return { kind: "level", level: opening[1].replace(/\.d3l$/i, "") };

  line = line.replace(/\s+$/, "");
  const added = BOT_ADDED_RE.exec(line) ?? BOT_SPAWNED_RE.exec(line);
  if (added) return { kind: "bot-added", name: added[1], slot: Number(added[2]) };
  const removed = BOT_REMOVED_RE.exec(line);
  if (removed) return { kind: "bot-removed", name: removed[1], slot: Number(removed[2]) };
  if (line === "All bots removed") return { kind: "bots-cleared" };
  return null;
}

const GLUE_POINT = /Ending level\.|Opening level '[^']*'\.\.\.|\d+ Percent Complete/;
/** Where the next message starts on the line: a level opening, or a "*" line (chat, a join or a leave). */
const NEXT_MESSAGE = /Opening level '|\*/;

/**
 * Split a console line where a message without a newline is followed by the next one: after a glue point, and
 * before a level opening or a "*" line ("Mission over." ... "Opening level 'X.d3l'..."). A "*" line ends with its
 * own newline and a chat line's text may contain anything, so it is taken whole: a player cannot type a glue point
 * and a join or a level opening after it.
 */
export function splitGluedLine(line: string): string[] {
  const out: string[] = [];
  let rest = line;
  while (rest && !rest.replace(/^[\s\b]+/, "").startsWith("*")) {
    const glue = GLUE_POINT.exec(rest);
    const next = NEXT_MESSAGE.exec(rest.slice(1));
    if (!glue && !next) break;
    const end = Math.min(glue ? glue.index + glue[0].length : Infinity, next ? next.index + 1 : Infinity);
    const part = rest.slice(0, end);
    if (part.replace(/[\s\b]+/g, "")) out.push(part);
    rest = rest.slice(end);
  }
  if (rest) out.push(rest);
  return out;
}

/** Classify every message on one console line (see splitGluedLine). */
export function parseConsoleLines(line: string): ConsoleLine[] {
  return splitGluedLine(line).flatMap((part) => parseConsoleLine(part) ?? []);
}

/**
 * Splits a console byte stream into lines, holding back a partial last line.
 * A partial line past MAX_LINE is handed out as it is, so the level-load
 * progress (no newline for many kilobytes) cannot hold back what follows.
 */
const MAX_LINE = 64 * 1024;

export class LineSplitter {
  private carry = "";

  push(chunk: string): string[] {
    let text = this.carry + chunk;
    // The console ends lines with CR LF; a chunk ending in CR may be half of one.
    const heldCr = text.endsWith("\r");
    if (heldCr) text = text.slice(0, -1);
    const parts = text.split(/\r\n|\n|\r/);
    this.carry = (parts.pop() ?? "") + (heldCr ? "\r" : "");
    if (this.carry.length > MAX_LINE) {
      parts.push(this.carry);
      this.carry = "";
    }
    return parts;
  }
}
