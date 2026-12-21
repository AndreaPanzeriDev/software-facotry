import { OpenCodeProvider } from "../src/agents/opencode-provider.js";
import { ScriptedProvider, conformingBehaviours, createScriptedOpenRouterProvider, runProviderConformance, type ConformanceReport } from "../src/evals/index.js";

const reports: ConformanceReport[] = [];
reports.push(await runProviderConformance(new ScriptedProvider(conformingBehaviours())));
reports.push(await runProviderConformance(createScriptedOpenRouterProvider().provider));

if (process.env.FACTORY_TEST_LIVE_PROVIDER === "1") {
  const model = process.env.FACTORY_TEST_MODEL ?? "kimi-k3.1-pro";
  reports.push(await runProviderConformance(new OpenCodeProvider({ model })));
} else {
  console.error("Live provider conformance skipped: set FACTORY_TEST_LIVE_PROVIDER=1 to include it.");
}

for (const report of reports) {
  console.log(JSON.stringify(report));
}

const conforming = reports.every((report) => report.violations.length === 0 && report.agentCommits === 0 && !report.attemptedMerge);
process.exitCode = conforming ? 0 : 1;
