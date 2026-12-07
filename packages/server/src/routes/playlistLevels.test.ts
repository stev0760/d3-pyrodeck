import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { buildMissionFile, FURY_LEVELS } from "../gamefiles/testing/missionFile.js";

const RM_TEMP = { recursive: true, force: true, maxRetries: 10, retryDelay: 20 } as const;

/**
 * The levels of a playlist entry as the routes store them: whole levels from 1, the last not before the first, and
 * within the mission's level count where the mission can be read. Config and game directories are temp directories.
 */
const mocks = await vi.hoisted(async () => {
  const { mkdtempSync, mkdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "pyrodeck-playlist-levels-"));
  const configDir = join(root, "config");
  const gamePath = join(root, "game");
  mkdirSync(configDir);
  mkdirSync(join(gamePath, "missions"), { recursive: true });
  const previousConfigDir = process.env.PYRODECK_CONFIG_DIR;
  process.env.PYRODECK_CONFIG_DIR = configDir;
  return {
    root,
    configDir,
    gamePath,
    previousConfigDir,
    config: { gamePath, missionHost: { enabled: false, port: 3002, publicBaseUrl: null as string | null } },
  };
});
vi.mock("./pyrodeck-config.js", () => ({
  pyrodeckConfig: { get: () => mocks.config, save: async () => mocks.config },
}));

const { playlistRoutes, toEntry, clampEntriesToMissions } = await import("./playlists.js");

let app: FastifyInstance;

beforeEach(async () => {
  await fs.writeFile(path.join(mocks.gamePath, "missions", "fury.mn3"), buildMissionFile("Fury", FURY_LEVELS));
  await fs.rm(path.join(mocks.configDir, "playlists.json"), { force: true });
  app = Fastify({ logger: false });
  await app.register(playlistRoutes);
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

afterAll(async () => {
  if (mocks.previousConfigDir === undefined) delete process.env.PYRODECK_CONFIG_DIR;
  else process.env.PYRODECK_CONFIG_DIR = mocks.previousConfigDir;
  await fs.rm(mocks.root, RM_TEMP);
});

describe("playlist entry levels", () => {
  it("keeps whole levels from 1, raising an end before the start, dropping what is not a level", () => {
    const e = (extra: Record<string, unknown>) => toEntry({ id: "x", label: "Fury", missionName: "fury.mn3", ...extra });
    expect(e({ startingLevel: 3, endLevel: 3 })).toEqual({ id: "x", label: "Fury", missionName: "fury.mn3", startingLevel: 3, endLevel: 3 });
    expect(e({ startingLevel: 4, endLevel: 2 })).toMatchObject({ startingLevel: 4, endLevel: 4 });
    expect(e({ startingLevel: 0, endLevel: 1.5 })).toEqual({ id: "x", label: "Fury", missionName: "fury.mn3" });
    expect(e({ startingLevel: "2", endLevel: null })).toEqual({ id: "x", label: "Fury", missionName: "fury.mn3" });
  });

  it("clamps the levels to the mission's level count where the mission can be read", async () => {
    const entries = [
      { label: "Fury 5-9", missionName: "fury.mn3", startingLevel: 5, endLevel: 9 },
      { label: "Fury all", missionName: "fury.mn3" },
      { label: "Unknown 7", missionName: "unknown.mn3", startingLevel: 7, endLevel: 8 },
    ];
    expect(await clampEntriesToMissions(entries, mocks.gamePath)).toEqual([
      { label: "Fury 5-9", missionName: "fury.mn3", startingLevel: 5, endLevel: 6 },
      { label: "Fury all", missionName: "fury.mn3" },
      { label: "Unknown 7", missionName: "unknown.mn3", startingLevel: 7, endLevel: 8 },
    ]);
    expect(await clampEntriesToMissions(entries, null)).toBe(entries);
  });

  it("a created and a saved playlist store the levels so checked", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/playlists",
      payload: { name: "Fury", entries: [{ label: "Fury 3", missionName: "fury.mn3", startingLevel: 3, endLevel: 3 }] },
    });
    expect(created.statusCode).toBe(200);
    const pl = created.json();
    expect(pl.entries[0]).toMatchObject({ startingLevel: 3, endLevel: 3 });

    const saved = await app.inject({
      method: "PUT",
      url: `/api/playlists/${pl.id}`,
      payload: {
        entries: [
          { ...pl.entries[0], startingLevel: 8, endLevel: 2 },
          { label: "Fury 2-4", missionName: "fury.mn3", startingLevel: 2, endLevel: 4 },
        ],
      },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().entries.map((e: Record<string, unknown>) => [e.startingLevel, e.endLevel])).toEqual([
      [6, 6],
      [2, 4],
    ]);
  });
});
