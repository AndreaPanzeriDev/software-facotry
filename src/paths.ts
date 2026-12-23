import { homedir } from "node:os";
import { resolve } from "node:path";
import { mkdir } from "node:fs/promises";

export interface FactoryPaths {
  root: string;
  database: string;
  projects: string;
  cache: string;
  logs: string;
}

export function getFactoryPaths(
  env: NodeJS.ProcessEnv = process.env,
  homeDirectory = homedir(),
): FactoryPaths {
  const configured = env.FACTORY_HOME?.trim();
  const root = resolve(
    configured || (process.platform === "win32" && env.APPDATA
      ? resolve(env.APPDATA, "Factory")
      : resolve(homeDirectory, ".factory")),
  );

  return {
    root,
    database: resolve(root, "factory.db"),
    projects: resolve(root, "projects"),
    cache: resolve(root, "cache"),
    logs: resolve(root, "logs"),
  };
}

export async function ensureFactoryHome(
  env: NodeJS.ProcessEnv = process.env,
): Promise<FactoryPaths> {
  const paths = getFactoryPaths(env);
  await Promise.all(
    [paths.root, paths.projects, paths.cache, paths.logs].map((directory) =>
      mkdir(directory, { recursive: true }),
    ),
  );
  return paths;
}
