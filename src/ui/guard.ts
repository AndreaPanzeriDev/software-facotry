import { readdir, readFile, stat } from "node:fs/promises";
import { extname, join, relative, resolve, sep } from "node:path";
import { CORE_API_ENDPOINTS } from "../api/server.js";
import { FactoryError } from "../errors/factory-error.js";

export interface DashboardViolation {
  file: string;
  code:
    | "dashboard_missing_entry"
    | "dashboard_file_type"
    | "dashboard_too_large"
    | "dashboard_external_resource"
    | "dashboard_inline_handler"
    | "dashboard_dynamic_code"
    | "dashboard_unknown_endpoint";
  detail: string;
}

export interface DashboardReport {
  root: string;
  files: string[];
  bytes: number;
  endpoints: string[];
  violations: DashboardViolation[];
}

const ALLOWED_EXTENSIONS = new Set([".html", ".css", ".js", ".mjs", ".json", ".svg", ".png", ".jpg", ".jpeg", ".webp", ".woff2", ".txt", ".md"]);
const TEXT_EXTENSIONS = new Set([".html", ".css", ".js", ".mjs", ".json", ".svg", ".txt", ".md"]);
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const EXTERNAL_URL = /(?:https?:)?\/\/[A-Za-z0-9.-]+\.[A-Za-z]{2,}[^\s"'`)]*/g;
const ALLOWED_EXTERNAL_PREFIXES = ["http://www.w3.org/", "https://www.w3.org/"];
const INLINE_HANDLER = /<[^>]+\son[a-z]+\s*=/i;
const DYNAMIC_CODE = /\beval\s*\(|new\s+Function\s*\(/;
const API_LITERAL = /(['"`])(\/api\/[^'"`]*)\1/g;

/** Endpoint paths a dashboard may call, derived from the Core API contract. */
export function allowedDashboardEndpoints(): string[] {
  return CORE_API_ENDPOINTS.map((endpoint) => endpoint.replace(/^(?:GET|POST)\s+/, ""));
}

function normalizeEndpoint(value: string): string {
  const path = value.split("?")[0]!.replace(/\/+$/, "") || "/";
  return path.replace(/\$\{[^}]*\}|:[A-Za-z0-9_]+|\{[^}]*\}/g, "{id}");
}

function endpointAllowed(normalized: string, allowed: string[]): boolean {
  if (allowed.includes(normalized)) return true;
  const action = /^\/api\/runs\/\{id\}\/actions\/(.+)$/.exec(normalized);
  if (!action) return false;
  return allowed.some((entry) => entry === `/api/runs/{id}/actions/${action[1]}`);
}

async function listFiles(root: string, directory: string, output: string[]): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      await listFiles(root, path, output);
    } else if (entry.isFile()) {
      output.push(path);
    }
  }
}

/**
 * Checks a generated dashboard before it is served. The UI is optional and
 * per-user, but it may only call the Core API and may not reach the network.
 */
export async function validateDashboard(root: string, options: { maxBytes?: number } = {}): Promise<DashboardReport> {
  const absoluteRoot = resolve(root);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const violations: DashboardViolation[] = [];
  const info = await stat(absoluteRoot).catch(() => null);
  if (!info || !info.isDirectory()) {
    return { root: absoluteRoot, files: [], bytes: 0, endpoints: [], violations: [{ file: ".", code: "dashboard_missing_entry", detail: "The dashboard directory does not exist" }] };
  }

  const files: string[] = [];
  await listFiles(absoluteRoot, absoluteRoot, files);
  const relativeFiles = files.map((file) => relative(absoluteRoot, file).split(sep).join("/")).sort();
  if (!relativeFiles.includes("index.html")) {
    violations.push({ file: ".", code: "dashboard_missing_entry", detail: "index.html is required" });
  }

  const allowed = allowedDashboardEndpoints();
  const endpoints = new Set<string>();
  let bytes = 0;
  for (const file of files) {
    const name = relative(absoluteRoot, file).split(sep).join("/");
    const extension = extname(file).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(extension) || name.split("/").some((part) => part === "..")) {
      violations.push({ file: name, code: "dashboard_file_type", detail: `Unsupported file: ${extension || name}` });
      continue;
    }
    bytes += (await stat(file)).size;
    if (!TEXT_EXTENSIONS.has(extension)) continue;
    const text = await readFile(file, "utf8");

    for (const match of text.matchAll(EXTERNAL_URL)) {
      const url = match[0];
      if (ALLOWED_EXTERNAL_PREFIXES.some((prefix) => url.startsWith(prefix))) continue;
      violations.push({ file: name, code: "dashboard_external_resource", detail: `External reference: ${url}` });
    }
    if (extension === ".html" && INLINE_HANDLER.test(text)) {
      violations.push({ file: name, code: "dashboard_inline_handler", detail: "Inline event handlers are not allowed" });
    }
    if ((extension === ".js" || extension === ".mjs") && DYNAMIC_CODE.test(text)) {
      violations.push({ file: name, code: "dashboard_dynamic_code", detail: "eval and new Function are not allowed" });
    }
    for (const match of text.matchAll(API_LITERAL)) {
      const normalized = normalizeEndpoint(match[2]!);
      if (endpointAllowed(normalized, allowed)) {
        endpoints.add(normalized);
      } else {
        violations.push({ file: name, code: "dashboard_unknown_endpoint", detail: `Endpoint outside the Core API: ${match[2]}` });
      }
    }
  }
  if (bytes > maxBytes) {
    violations.push({ file: ".", code: "dashboard_too_large", detail: `The dashboard is ${bytes} bytes, the limit is ${maxBytes}` });
  }

  return { root: absoluteRoot, files: relativeFiles, bytes, endpoints: [...endpoints].sort(), violations };
}

export function assertDashboard(report: DashboardReport): void {
  if (report.violations.length === 0) return;
  throw new FactoryError({
    code: "dashboard_invalid",
    message: `The dashboard has ${report.violations.length} violation(s)`,
    details: { violations: report.violations },
  });
}
