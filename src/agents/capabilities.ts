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

export async function resolveModelForTask(provider: AgentProvider, task: TaskEnvelope, model: string): Promise<ModelDescriptor> {
  const health = await provider.healthCheck();
  if (health.status === "unavailable") {
    throw new FactoryError({ code: "provider_unavailable", message: `Provider ${provider.manifest().id} is unavailable` });
  }
  const descriptor = (await provider.discoverModels()).find((candidate) => candidate.model === model);
  if (!descriptor) {
    throw new FactoryError({ code: "model_not_found", message: `Model not available: ${model}` });
  }
  const required = new Set<keyof ModelDescriptor["capabilities"]>(["structuredOutput"]);
  for (const capability of ROLE_CAPABILITIES[task.role] ?? []) required.add(capability);
  if (task.allowed_tools.includes("shell")) required.add("shell");
  if (task.allowed_tools.includes("browser")) required.add("browser");

  const anyOf: Array<Array<keyof ModelDescriptor["capabilities"]>> = [...(ROLE_ANY_CAPABILITIES[task.role] ?? [])];
  const web: Array<keyof ModelDescriptor["capabilities"]> = [];
  if (task.allowed_tools.includes("web_search")) web.push("webSearch");
  if (task.allowed_tools.includes("web_fetch")) web.push("webFetch");
  if (web.length > 0) anyOf.push(web);

  for (const capability of required) {
    if (descriptor.capabilities[capability] !== true) {
      throw new FactoryError({
        code: "provider_capability_missing",
        message: `Model ${model} lacks ${capability} required for ${task.role}`,
        details: { provider: descriptor.provider, model, capability, role: task.role },
      });
    }
  }
  for (const alternatives of anyOf) {
    if (!alternatives.some((capability) => descriptor.capabilities[capability] === true)) {
      throw new FactoryError({
        code: "provider_capability_missing",
        message: `Model ${model} lacks ${alternatives.join(" or ")} required for ${task.role}`,
        details: { provider: descriptor.provider, model, capabilities: alternatives, role: task.role },
      });
    }
  }
  return descriptor;
}
