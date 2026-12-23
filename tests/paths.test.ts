import { access } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { ensureFactoryHome, getFactoryPaths } from "../src/paths.js";
import { createTestWorkspace } from "./helpers/workspace.js";

describe("factory home", () => {
  it("uses an isolated FACTORY_HOME and creates only its own directories", async () => {
    const workspace = await createTestWorkspace();
    try {
      const paths = getFactoryPaths({ FACTORY_HOME: workspace.factoryHome });
      expect(paths.root).toBe(workspace.factoryHome);
      expect(isAbsolute(paths.database)).toBe(true);
      for (const directory of [paths.root, paths.projects, paths.cache, paths.logs]) {
        await access(directory);
        expect(relative(workspace.root, directory).startsWith("..")).toBe(false);
      }
    } finally {
      await workspace.cleanup();
    }
  });

  it("falls back to a home-local directory", () => {
    const paths = getFactoryPaths({}, "/home/example");
    expect(paths.root).toBe("/home/example/.factory");
    expect(paths.database).toBe("/home/example/.factory/factory.db");
  });

  it("is idempotent when ensuring the directory tree", async () => {
    const workspace = await createTestWorkspace();
    try {
      const first = await ensureFactoryHome({ FACTORY_HOME: workspace.factoryHome });
      const second = await ensureFactoryHome({ FACTORY_HOME: workspace.factoryHome });
      expect(second).toEqual(first);
    } finally {
      await workspace.cleanup();
    }
  });
});
