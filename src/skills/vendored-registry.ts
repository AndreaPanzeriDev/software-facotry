import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FactoryError } from "../errors/factory-error.js";

export interface VendoredSkill {
  id: string;
  repository: string;
  path: string;
  pinned_commit: string;
  track: string;
  local_path: string;
  license: string;
  generated_from?: string;
}

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** Read-only view of the vendored skill bundle recorded in skills/upstream.lock.json. */
export class VendoredSkillRegistry {
  private constructor(private readonly skills: VendoredSkill[]) {}

  static load(root = packageRoot): VendoredSkillRegistry {
    const lock = JSON.parse(readFileSync(resolve(root, "skills/upstream.lock.json"), "utf8")) as VendoredSkill[];
    return new VendoredSkillRegistry(lock);
  }

  get(id: string): VendoredSkill {
    const skill = this.skills.find((entry) => entry.id === id);
    if (!skill) throw new FactoryError({ code: "vendored_skill_not_found", message: `Vendored skill not found: ${id}` });
    return skill;
  }

  list(): VendoredSkill[] {
    return [...this.skills];
  }

  prompt(id: string): string {
    const skill = this.get(id);
    try {
      return readFileSync(resolve(packageRoot, skill.local_path, "SKILL.md"), "utf8");
    } catch (error) {
      throw new FactoryError({ code: "vendored_skill_file_missing", message: `Missing SKILL.md for ${id}`, cause: error });
    }
  }

  versions(ids: string[]): Record<string, string> {
    return Object.fromEntries(ids.map((id) => [id, this.get(id).pinned_commit.slice(0, 12)]));
  }
}
