import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createCoreServer, type CoreApiActions } from "../api/server.js";
import type { FactoryDatabase } from "../persistence/database.js";
import { assertDashboard, validateDashboard, type DashboardReport } from "./guard.js";

export interface UiServerOptions {
  root?: string;
  port?: number;
  projectId?: string | null;
  actions?: CoreApiActions;
}

export interface RunningUiServer {
  server: Server;
  url: string;
  dashboard: DashboardReport | null;
  close(): Promise<void>;
}

/**
 * Serves the Core API and, when a dashboard is given, the validated static files.
 * The listener is bound to loopback only and a dashboard is never served when it
 * breaks the guard.
 */
export async function startUiServer(database: FactoryDatabase, options: UiServerOptions): Promise<RunningUiServer> {
  let dashboard: DashboardReport | null = null;
  if (options.root) {
    const candidate = await validateDashboard(options.root);
    const onlyMissing = candidate.violations.length === 1 && candidate.violations[0]?.code === "dashboard_missing_entry";
    // A dashboard is optional: if none was generated yet, serve the Core fallback page.
    if (!onlyMissing) {
      assertDashboard(candidate);
      dashboard = candidate;
    }
  }

  const server = createCoreServer({
    database,
    projectId: options.projectId ?? null,
    ...(options.actions ? { actions: options.actions } : {}),
    ...(dashboard ? { staticRoot: dashboard.root } : {}),
  });
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => resolveListen());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    url: `http://127.0.0.1:${port}`,
    dashboard,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}
