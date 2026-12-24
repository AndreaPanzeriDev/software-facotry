import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import { FactoryError } from "../errors/factory-error.js";
import type { FactoryDatabase } from "../persistence/database.js";
import { ProjectService } from "../projects/project-service.js";
import { StatsService } from "../stats/stats-service.js";
import { InputRequestRepository } from "../persistence/input-requests.js";
import { DEFAULT_DASHBOARD_HTML, QUESTIONS_WIDGET_JS, QUESTIONS_WIDGET_ROUTE, injectQuestionsWidget } from "../ui/questions-widget.js";

/** Endpoints a generated dashboard may call. Anything else is rejected by the UI guard. */
export const CORE_API_ENDPOINTS = [
  "GET /api/health",
  "GET /api/projects",
  "GET /api/runs",
  "GET /api/runs/{id}",
  "GET /api/stats",
  "GET /api/questions",
  "POST /api/runs/{id}/actions/approve-local",
  "POST /api/runs/{id}/actions/answer",
  "POST /api/runs/{id}/actions/pause",
  "POST /api/runs/{id}/actions/resume",
] as const;

export interface CoreApiActions {
  approveLocal?(runId: string, actorId: string): Promise<unknown> | unknown;
  pause?(runId: string): Promise<unknown> | unknown;
  resume?(runId: string): Promise<unknown> | unknown;
  answer?(runId: string, input: {
    requestId: string;
    answers: Array<{ questionId: string; answer: string }>;
    actorId?: string;
  }): Promise<unknown> | unknown;
}

function questionBatchView(batch: ReturnType<InputRequestRepository["get"]>) {
  return {
    id: batch.id,
    projectId: batch.projectId,
    runId: batch.runId,
    workItemId: batch.workItemId,
    role: batch.role,
    stage: batch.stage,
    round: batch.round,
    status: batch.status,
    questions: batch.questions,
    answers: batch.answers,
    context: batch.context,
    actorId: batch.actorId,
    createdAt: batch.createdAt,
    answeredAt: batch.answeredAt,
    resumedAt: batch.resumedAt,
  };
}

export interface CoreApiOptions {
  database: FactoryDatabase;
  projectId?: string | null;
  actions?: CoreApiActions;
  staticRoot?: string;
  maxBodyBytes?: number;
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};

function send(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(payload);
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > maxBytes) throw new FactoryError({ code: "api_body_too_large", message: "Request body is too large" });
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch (error) {
    throw new FactoryError({ code: "api_body_invalid", message: "Request body is not valid JSON", cause: error });
  }
}

function isLoopback(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

/** Local JSON API over the factory database, plus optional static hosting of a generated dashboard. */
export function createCoreServer(options: CoreApiOptions): Server {
  const maxBodyBytes = options.maxBodyBytes ?? 64 * 1024;
  const staticRoot = options.staticRoot ? resolve(options.staticRoot) : null;

  return createServer((req, res) => {
    void (async () => {
      try {
        if (!isLoopback(req.socket.remoteAddress)) {
          send(res, 403, { error: "forbidden" });
          return;
        }
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const path = url.pathname;
        const method = req.method ?? "GET";

        if (path.startsWith("/api/")) {
          if (path === "/api/health" && method === "GET") {
            send(res, 200, { status: "ok", endpoints: CORE_API_ENDPOINTS });
            return;
          }
          if (path === "/api/projects" && method === "GET") {
            send(res, 200, { projects: new ProjectService(options.database).list() });
            return;
          }
          if (path === "/api/runs" && method === "GET") {
            const project = url.searchParams.get("project") ?? options.projectId ?? null;
            const rows = project
              ? options.database.prepare("SELECT * FROM runs WHERE project_id = ? ORDER BY created_at DESC").all(project)
              : options.database.prepare("SELECT * FROM runs ORDER BY created_at DESC").all();
            send(res, 200, { runs: (rows as Array<Record<string, unknown>>).map(runView) });
            return;
          }
          if (path === "/api/stats" && method === "GET") {
            const project = url.searchParams.get("project") ?? options.projectId ?? null;
            send(res, 200, new StatsService(options.database).forProject(project));
            return;
          }
          if (path === "/api/questions" && method === "GET") {
            const project = url.searchParams.get("project") ?? options.projectId ?? null;
            const inbox = new InputRequestRepository(options.database).listOpenInbox(project);
            send(res, 200, {
              canAnswer: Boolean(options.actions?.answer),
              questions: inbox.map((view) => ({
                ...questionBatchView(view),
                issueNumber: view.issueNumber,
                workItemTitle: view.workItemTitle,
                runState: view.runState,
              })),
            });
            return;
          }
          const detail = /^\/api\/runs\/([^/]+)$/.exec(path);
          if (detail && method === "GET") {
            const row = options.database.prepare("SELECT * FROM runs WHERE id = ?").get(detail[1]) as Record<string, unknown> | undefined;
            if (!row) {
              send(res, 404, { error: "run_not_found" });
              return;
            }
            send(res, 200, {
              run: runView(row),
              attempts: options.database.prepare("SELECT id, role, ordinal, provider, model, status, started_at, ended_at FROM attempts WHERE run_id = ? ORDER BY created_at").all(detail[1]),
              findings: options.database.prepare("SELECT id, review_round, owner, class, severity, location, description, status FROM findings WHERE run_id = ? ORDER BY review_round, id").all(detail[1]),
              evidence: options.database.prepare("SELECT id, type, uri, head_sha, privacy, created_at FROM evidence WHERE run_id = ? ORDER BY created_at").all(detail[1]),
              approvals: options.database.prepare("SELECT id, kind, head_sha, actor_id, decision, created_at FROM approvals WHERE run_id = ? ORDER BY created_at").all(detail[1]),
              events: options.database.prepare("SELECT id, event_type, from_state, to_state, created_at FROM run_events WHERE run_id = ? ORDER BY id DESC LIMIT 100").all(detail[1]),
              questions: new InputRequestRepository(options.database).listForRun(detail[1]!).map(questionBatchView),
            });
            return;
          }
          const action = /^\/api\/runs\/([^/]+)\/actions\/([a-z-]+)$/.exec(path);
          if (action && method === "POST") {
            const body = (await readBody(req, maxBodyBytes)) as { actorId?: string; requestId?: string; answers?: unknown };
            const [runId, name] = [action[1]!, action[2]!];
            if (!options.database.prepare("SELECT 1 FROM runs WHERE id = ?").get(runId)) {
              send(res, 404, { error: "run_not_found" });
              return;
            }
            if (name === "answer") {
              if (!options.actions?.answer) {
                send(res, 501, { error: "action_unavailable" });
                return;
              }
              const answers = Array.isArray(body.answers) ? body.answers.map((entry) => {
                const item = entry as { questionId?: unknown; answer?: unknown };
                return {
                  questionId: typeof item.questionId === "string" ? item.questionId : "",
                  answer: typeof item.answer === "string" ? item.answer : "",
                };
              }) : [];
              if (!body.requestId || answers.length === 0 || answers.some((entry) => !entry.questionId || !entry.answer.trim())) {
                send(res, 400, { error: "question_answers_required", message: "requestId and non-empty answers for every question are required" });
                return;
              }
              try {
                const result = await options.actions.answer(runId, {
                  requestId: body.requestId,
                  answers,
                  ...(typeof body.actorId === "string" ? { actorId: body.actorId } : {}),
                });
                send(res, 200, { result });
              } catch (error) {
                const code = error instanceof FactoryError ? error.code : "internal_error";
                const status = code === "question_request_not_found" ? 404 : code === "question_request_not_open" ? 409 : 400;
                send(res, status, { error: code, message: error instanceof Error ? error.message : String(error) });
              }
              return;
            }
            const handlers: Record<string, ((id: string, actor: string) => Promise<unknown> | unknown) | undefined> = {
              "approve-local": options.actions?.approveLocal
                ? (id: string, actor: string) => options.actions!.approveLocal!(id, actor)
                : undefined,
              pause: options.actions?.pause ? (id: string) => options.actions!.pause!(id) : undefined,
              resume: options.actions?.resume ? (id: string) => options.actions!.resume!(id) : undefined,
            };
            const handler = handlers[name];
            if (!handler) {
              send(res, 501, { error: "action_unavailable" });
              return;
            }
            if (name === "approve-local" && !body.actorId) {
              send(res, 400, { error: "actor_required" });
              return;
            }
            send(res, 200, { result: await handler(runId, body.actorId ?? "api") });
            return;
          }
          send(res, 404, { error: "not_found" });
          return;
        }

        if (path === QUESTIONS_WIDGET_ROUTE && method === "GET") {
          res.writeHead(200, {
            "content-type": "text/javascript; charset=utf-8",
            "content-security-policy": "default-src 'self'",
            "x-content-type-options": "nosniff",
            "cache-control": "no-store",
          });
          res.end(QUESTIONS_WIDGET_JS);
          return;
        }

        if (method === "GET" && (path === "/" || path === "/index.html") && !staticRoot) {
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'",
            "x-content-type-options": "nosniff",
            "cache-control": "no-store",
          });
          res.end(injectQuestionsWidget(DEFAULT_DASHBOARD_HTML));
          return;
        }

        if (staticRoot && method === "GET" && (path === "/" || path === "/index.html" || path.startsWith("/ui/"))) {
          const relative = path === "/" || path === "/index.html" ? "index.html" : path.slice("/ui/".length);
          const target = resolve(join(staticRoot, normalize(relative)));
          if (target !== staticRoot && !target.startsWith(staticRoot + sep)) {
            send(res, 403, { error: "forbidden" });
            return;
          }
          const info = await stat(target).catch(() => null);
          if (!info || !info.isFile()) {
            send(res, 404, { error: "not_found" });
            return;
          }
          const raw = await readFile(target);
          const content = target.endsWith(".html") ? Buffer.from(injectQuestionsWidget(raw.toString("utf8")), "utf8") : raw;
          res.writeHead(200, {
            "content-type": CONTENT_TYPES[extname(target).toLowerCase()] ?? "application/octet-stream",
            "content-security-policy": "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'",
            "x-content-type-options": "nosniff",
            "cache-control": "no-store",
          });
          res.end(content);
          return;
        }
        send(res, 404, { error: "not_found" });
      } catch (error) {
        const code = error instanceof FactoryError ? error.code : "internal_error";
        send(res, code === "api_body_invalid" || code === "api_body_too_large" ? 400 : 500, { error: code });
      }
    })();
  });
}

function runView(row: Record<string, unknown>) {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    workItemId: String(row.work_item_id),
    state: String(row.state),
    resumeState: row.resume_state ? String(row.resume_state) : null,
    baseBranch: String(row.base_branch),
    testBranch: String(row.test_branch),
    headSha: row.head_sha ? String(row.head_sha) : null,
    testMergeSha: row.test_merge_sha ? String(row.test_merge_sha) : null,
    masterPrNumber: row.master_pr_number ? Number(row.master_pr_number) : null,
    masterPrUrl: row.master_pr_url ? String(row.master_pr_url) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    completedAt: row.completed_at ? String(row.completed_at) : null,
  };
}
