import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

interface UpstreamEntry {
  id: string;
  repository: string;
  path: string;
  pinned_commit: string;
  track: string;
  local_path: string;
  license: string;
}

describe("vendored skill bundle", () => {
  it("contains provenance, licenses and pinned commits for every skill", async () => {
    const lock = JSON.parse(await readFile(resolve("skills/upstream.lock.json"), "utf8")) as UpstreamEntry[];
    expect(lock).toHaveLength(31);
    for (const entry of lock) {
      expect(entry.repository).toMatch(/^https:\/\/github.com\//);
      expect(entry.pinned_commit).toMatch(/^[a-f0-9]{40}$/);
      expect(entry.local_path).toMatch(/^skills\/vendor\//);
      expect(["MIT", "Apache-2.0"]).toContain(entry.license);
      const metadata = JSON.parse(await readFile(resolve(entry.local_path, "UPSTREAM.json"), "utf8"));
      expect(metadata.id).toBe(entry.id);
      expect(metadata.pinned_commit).toBe(entry.pinned_commit);
    }
  });

  it("provides a runnable SKILL.md and an upstream license for every copy", async () => {
    const lock = JSON.parse(await readFile(resolve("skills/upstream.lock.json"), "utf8")) as UpstreamEntry[];
    for (const entry of lock) {
      await expect(stat(resolve(entry.local_path, "SKILL.md")), entry.id).resolves.toBeDefined();
      await expect(stat(resolve(entry.local_path, "UPSTREAM_LICENSE")), entry.id).resolves.toBeDefined();
    }
  });

  it("matches every distributed checksum", async () => {
    const checksums = await readFile(resolve("skills/checksums.sha256"), "utf8");
    for (const line of checksums.split("\n").filter(Boolean)) {
      const [expected, path] = line.split("  ");
      const content = await readFile(resolve(path!));
      expect(createHash("sha256").update(content).digest("hex"), path).toBe(expected);
    }
  });
});
