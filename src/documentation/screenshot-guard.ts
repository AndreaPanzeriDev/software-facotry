import { open, stat } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { FactoryError } from "../errors/factory-error.js";

export interface ScreenshotPolicy {
  assetsPath: string;
  maxBytes?: number;
}

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;

function under(root: string, file: string): boolean {
  const rel = relative(root, file);
  return rel !== "" && !rel.startsWith("..") && !rel.startsWith("/");
}

function detect(header: Buffer): "png" | "jpeg" | "webp" | null {
  if (header.length >= 8 && header.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) return "jpeg";
  if (header.length >= 12 && header.subarray(0, 4).toString("ascii") === "RIFF" && header.subarray(8, 12).toString("ascii") === "WEBP") return "webp";
  return null;
}

const EXTENSIONS: Record<string, "png" | "jpeg" | "webp"> = {
  ".png": "png",
  ".jpg": "jpeg",
  ".jpeg": "jpeg",
  ".webp": "webp",
};

/**
 * A screenshot must live under the assets path, be a real raster image whose content
 * matches its extension, and stay within the size limit.
 */
export async function assertScreenshot(
  worktreePath: string,
  relativePath: string,
  policy: ScreenshotPolicy,
): Promise<{ absolutePath: string; bytes: number; format: "png" | "jpeg" | "webp" }> {
  if (relativePath.startsWith("/") || relativePath.split(/[\\/]/).includes("..")) {
    throw new FactoryError({ code: "screenshot_not_allowed", message: `Invalid screenshot path: ${relativePath}` });
  }
  const absolutePath = resolve(worktreePath, relativePath);
  const assetsRoot = resolve(worktreePath, policy.assetsPath);
  if (!under(assetsRoot, absolutePath)) {
    throw new FactoryError({ code: "screenshot_not_allowed", message: `Screenshot is outside the assets path: ${relativePath}` });
  }
  const extension = relativePath.slice(relativePath.lastIndexOf(".")).toLowerCase();
  const expected = EXTENSIONS[extension];
  if (!expected) {
    throw new FactoryError({ code: "screenshot_invalid", message: `Unsupported screenshot extension: ${extension || "(none)"}` });
  }
  let bytes: number;
  try {
    bytes = (await stat(absolutePath)).size;
  } catch (error) {
    throw new FactoryError({ code: "screenshot_missing", message: `Screenshot does not exist: ${relativePath}`, cause: error });
  }
  if (bytes > (policy.maxBytes ?? DEFAULT_MAX_BYTES)) {
    throw new FactoryError({ code: "screenshot_invalid", message: `Screenshot exceeds the size limit: ${relativePath}`, details: { bytes } });
  }
  const handle = await open(absolutePath, "r");
  try {
    const header = Buffer.alloc(16);
    await handle.read(header, 0, 16, 0);
    const format = detect(header);
    if (format !== expected) {
      throw new FactoryError({ code: "screenshot_invalid", message: `Screenshot content does not match its extension: ${relativePath}` });
    }
    return { absolutePath, bytes, format };
  } finally {
    await handle.close();
  }
}
