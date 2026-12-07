/**
 * A mission file (.mn3, a HOG2 archive laid out as cfile/hogfile.h has it) for tests: its .msn names the mission and
 * lists `levels` as LEVEL n / MINE file pairs, level 1 first, each level file a few bytes.
 */
export function buildMissionFile(name: string, levels: string[], extraMsnLines: string[] = []): Buffer {
  const msn = [
    `NAME\t\t${name}`,
    `NUMLEVELS\t${levels.length}`,
    "MULTI\t\tYES",
    ...extraMsnLines,
    "",
    ...levels.flatMap((file, i) => [`LEVEL\t\t${i + 1}`, `MINE\t\t${file}`, ""]),
  ].join("\r\n");
  return buildHog([
    ...levels.map((file) => ({ name: file, data: Buffer.alloc(64, 7) })),
    { name: `${name.replace(/\W/g, "").toLowerCase() || "mission"}.msn`, data: Buffer.from(msn, "latin1") },
  ]);
}

/** A HOG2 archive of `files`, in order. */
export function buildHog(files: { name: string; data: Buffer }[]): Buffer {
  const header = Buffer.alloc(68);
  header.write("HOG2", 0, "latin1");
  header.writeUInt32LE(files.length, 4);
  header.writeUInt32LE(68 + files.length * 48, 8);
  const table = Buffer.alloc(files.length * 48);
  files.forEach((f, i) => {
    table.write(f.name, i * 48, "latin1");
    table.writeUInt32LE(f.data.length, i * 48 + 40);
  });
  return Buffer.concat([header, table, ...files.map((f) => f.data)]);
}

/** Fury's six levels, as its .msn lists them. */
export const FURY_LEVELS = ["TheCore.d3l", "HalfPipe.d3l", "InfernalBolt.d3l", "Insomniac.d3l", "Taurus.d3l", "Paranoia.d3l"];
