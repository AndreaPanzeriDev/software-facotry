import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { VENDOR_SOURCES } from "./vendor-sources.mjs";

const execFileAsync = promisify(execFile);
const root = process.cwd();
const replace = process.argv.includes("--replace");
const onlyIndex = process.argv.indexOf("--only");
const only = onlyIndex >= 0 ? process.argv[onlyIndex + 1] : undefined;
const temp = await mkdtemp(join(tmpdir(), "factory-vendor-import-"));

try {
  for (const source of VENDOR_SOURCES) {
    if (only && source.id !== only) continue;
    const repositoryDir = join(temp, source.id.replace(/[^a-zA-Z0-9_-]/g, "-"));
    const sparsePaths = [...new Set([source.path, source.licenseFile, source.noticeFile].filter(Boolean))];
    await execFileAsync("git", ["clone", "--quiet", "--depth", "1", "--filter=blob:none", "--sparse", source.repository, repositoryDir]);
    if (source.pinned_commit) {
      await execFileAsync("git", ["-C", repositoryDir, "fetch", "--depth", "1", "origin", source.pinned_commit]);
      await execFileAsync("git", ["-C", repositoryDir, "checkout", source.pinned_commit]);
    }
    await execFileAsync("git", ["-C", repositoryDir, "sparse-checkout", "set", "--skip-checks", ...sparsePaths]);
    const { stdout: pinnedCommit } = await execFileAsync("git", ["-C", repositoryDir, "rev-parse", "HEAD"]);
    const destination = resolve(root, source.local);
    if (await exists(destination)) {
      if (!replace) throw new Error(`Destination exists (use --replace to overwrite): ${source.local}`);
      await rm(destination, { recursive: true, force: true });
    }
    await mkdir(destination, { recursive: true });
    const sourcePath = resolve(repositoryDir, source.path);
    const sourceStats = await stat(sourcePath);
    if (sourceStats.isDirectory()) {
      await cp(sourcePath, destination, { recursive: true });
    } else {
      await cp(sourcePath, resolve(destination, source.path.split("/").pop()));
    }
    if (source.licenseFile) {
      await cp(resolve(repositoryDir, source.licenseFile), resolve(destination, "UPSTREAM_LICENSE"), { force: true });
    }
    if (source.noticeFile) {
      await cp(resolve(repositoryDir, source.noticeFile), resolve(destination, "UPSTREAM_NOTICE.md"), { force: true });
    }
    const metadata = {
      id: source.id,
      repository: source.repository,
      path: source.path,
      pinned_commit: pinnedCommit.trim(),
      track: "main",
      local_path: source.local,
      license: source.license,
      ...(source.generated_from ? { generated_from: source.generated_from } : {}),
    };
    await writeFile(resolve(destination, "UPSTREAM.json"), `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
    console.log(`Vendored ${source.id} @ ${metadata.pinned_commit.slice(0, 12)}`);
  }

  const lock = VENDOR_SOURCES.map((source) => {
    return JSON.parse(readFileSync(resolve(root, source.local, "UPSTREAM.json"), "utf8"));
  });
  await writeFile(resolve(root, "skills/upstream.lock.json"), `${JSON.stringify(lock, null, 2)}\n`, "utf8");
  await writeFile(resolve(root, "skills/checksums.sha256"), await checksums(), "utf8");
  console.log(`Wrote ${lock.length} upstream records and checksums`);
} finally {
  await rm(temp, { recursive: true, force: true });
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function checksums() {
  const lines = [];
  for (const source of VENDOR_SOURCES) {
    const destination = resolve(root, source.local);
    for (const file of await files(destination)) {
      if (["UPSTREAM.json", "UPSTREAM_LICENSE", "UPSTREAM_NOTICE.md"].includes(file)) continue;
      const content = await readFile(resolve(destination, file));
      const hash = createHash("sha256").update(content).digest("hex");
      lines.push(`${hash}  ${source.local}/${file}`);
    }
  }
  return `${lines.sort().join("\n")}\n`;
}

async function files(directory, prefix = "") {
  const { readdir } = await import("node:fs/promises");
  const entries = await readdir(directory, { withFileTypes: true });
  const output = [];
  for (const entry of entries) {
    const relative = `${prefix}${entry.name}`;
    if (entry.isDirectory()) output.push(...await files(resolve(directory, entry.name), `${relative}/`));
    else output.push(relative);
  }
  return output;
}
