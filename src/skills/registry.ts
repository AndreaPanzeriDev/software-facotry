import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FactoryError } from "../errors/factory-error.js";

export interface InternalSkill {
  id: string;
  path: string;
  version: string;
  role: string;
  sha256: string;
}

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** Read-only view of the internal skill bundle recorded in skills/internal.lock.json. */
export class SkillRegistry {
  private constructor(private readonly skills: InternalSkill[]) {}

  static load(root = packageRoot): SkillRegistry {
    const lock = JSON.parse(readFileSync(resolve(root, "skills/internal.lock.json"), "utf8")) as InternalSkill[];
    return new SkillRegistry(lock);
  }

  get(id: string): InternalSkill {
    const skill = this.skills.find((entry) => entry.id === id);
    if (!skill) throw new FactoryError({ code: "skill_not_found", message: `Internal skill not found: ${id}` });
    return skill;
  }

  list(): InternalSkill[] {
    return [...this.skills];
  }

  versions(): Record<string, string> {
    return Object.fromEntries(this.skills.map((skill) => [skill.role, skill.version]));
  }

  prompt(id: string): string {
    const skill = this.get(id);
    return readFileSync(resolve(packageRoot, skill.path), "utf8");
  }
}
