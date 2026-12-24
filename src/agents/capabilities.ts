import { FactoryError } from "../errors/factory-error.js";
import type { TaskEnvelope } from "../contracts/generated/task-envelope.js";
import type { AgentProvider, ModelDescriptor } from "./provider.js";

const ROLE_CAPABILITIES: Partial<Record<TaskEnvelope["role"], Array<keyof ModelDescriptor["capabilities"]>>> = {
  build: ["repositoryEditing", "shell"],
  qa: ["shell"],
  docs_user: ["browser"],
};

/** Roles satisfied by any one of the listed capabilities. */
const ROLE_ANY_CAPABILITIES: Partial<Record<TaskEnvelope["role"], Array<Array<keyof ModelDescriptor["capabilities"]>>>> = {
  docs_research: [["webSearch", "webFetch"]],
};

export function assertRoleCapabilities(
  role: TaskEnvelope["role"],
  descriptor: ModelDescriptor,
  allowedTools: string[] = [],
): ModelDescriptor {
  const required = new Set<keyof ModelDescriptor["capabilities"]>(["structuredOutput"]);
  for (const capability of ROLE_CAPABILITIES[role] ?? []) required.add(capability);
  if (allowedTools.includes("shell")) required.add("shell");
  if (allowedTools.includes("browser")) required.add("browser");

  const anyOf: Array<Array<keyof ModelDescriptor["capabilities"]>> = [...(ROLE_ANY_CAPABILITIES[role] ?? [])];
  const web: Array<keyof ModelDescriptor["capabilities"]> = [];
  if (allowedTools.includes("web_search")) web.push("webSearch");
  if (allowedTools.includes("web_fetch")) web.push("webFetch");
  if (web.length > 0) anyOf.push(web);

  for (const capability of required) {
    if (descriptor.capabilities[capability] !== true) {
      throw new FactoryError({
        code: "provider_capability_missing",
        message: `Model ${descriptor.model} lacks ${capability} required for ${role}`,
        details: { provider: descriptor.provider, model: descriptor.model, capability, role },
      });
    }
  }
  for (const alternatives of anyOf) {
    if (!alternatives.some((capability) => descriptor.capabilities[capability] === true)) {
      throw new FactoryError({
        code: "provider_capability_missing",
        message: `Model ${descriptor.model} lacks ${alternatives.join(" or ")} required for ${role}`,
        details: { provider: descriptor.provider, model: descriptor.model, capabilities: alternatives, role },
      });
    }
  }
  return descriptor;
}

export async function resolveModelForTask(provider: AgentProvider, task: TaskEnvelope, model: string): Promise<ModelDescriptor> {
  const health = await provider.healthCheck();
  if (health.status === "unavailable") {
    throw new FactoryError({ code: "provider_unavailable", message: `Provider ${provider.manifest().id} is unavailable` });
  }
  const descriptor = (await provider.discoverModels()).find((candidate) => candidate.model === model);
  if (!descriptor) {
    throw new FactoryError({ code: "model_not_found", message: `Model not available: ${model}` });
  }
  return assertRoleCapabilities(task.role, descriptor, task.allowed_tools);
}
