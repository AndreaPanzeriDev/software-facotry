import { FactoryError } from "../errors/factory-error.js";
import { startUiServer } from "../ui/serve.js";
import { approveLocal } from "./run-command.js";
import { executeWorkerPass } from "./worker-command.js";
import { QuestionService } from "../questions/index.js";
import { loadConfig, openCliContext, projectRoot, type CliContext, type CliRuntime } from "./runtime.js";

export interface UiServeOptions {
  root?: string;
  port?: number;
  readOnly?: boolean;
  worker?: boolean;
  workerEvery?: number;
  signal?: AbortSignal;
}

export interface UiServeDependencies {
  /** Injected in tests to use scripted providers; default runs a real worker pass with its own Core lock. */
  workerPass?: () => Promise<unknown>;
  onStarted?: (info: { url: string; workerEnabled: boolean; dashboardFiles: number; endpoints: string[] }) => void;
}

async function defaultWorkerPass(runtime: CliRuntime): Promise<void> {
  const workerContext = await openCliContext(runtime, { lock: true });
  try {
    await executeWorkerPass(workerContext);
  } finally {
    workerContext.database.close();
    await workerContext.release();
  }
}

/**
 * Runs the local Factory UI server. The HTTP context itself holds no Core lock;
 * the built-in worker acquires core.lock per pass and wakes immediately after an answer.
 */
export async function executeUiServe(
  runtime: CliRuntime,
  context: CliContext,
  options: UiServeOptions,
  dependencies: UiServeDependencies = {},
): Promise<void> {
  const withWorker = !options.readOnly && options.worker !== false;
  const everySeconds = Math.max(1, options.workerEvery ?? 30);
  let stopping = false;
  let pendingWake = false;
  let timer: NodeJS.Timeout | undefined;
  let wakeSleep: (() => void) | undefined;

  const wakeWorker = (): void => {
    if (wakeSleep) {
      if (timer) clearTimeout(timer);
      const wake = wakeSleep;
      wakeSleep = undefined;
      wake();
    } else {
      pendingWake = true;
    }
  };

  const stopWorker = (): void => {
    stopping = true;
    if (timer) clearTimeout(timer);
    const wake = wakeSleep;
    wakeSleep = undefined;
    wake?.();
  };

  const runPass = dependencies.workerPass
    ?? (async () => {
      try {
        await defaultWorkerPass(runtime);
      } catch (error) {
        if (error instanceof FactoryError && error.code === "factory_locked") return;
        throw error;
      }
    });

  const running = await startUiServer(context.database, {
    root: options.root ?? `${projectRoot(runtime)}/.factory/ui`,
    port: options.port ?? 4317,
    projectId: (await loadConfig(runtime).catch(() => undefined))?.config.project.id ?? null,
    ...(options.readOnly ? {} : {
      actions: {
        approveLocal: (runId: string, actorId: string) => approveLocal(context, runId, actorId),
        pause: (runId: string) => context.workflow.pause(runId, "ui"),
        resume: (runId: string) => context.workflow.resume(runId),
        answer: (runId, input) => {
          const questions = new QuestionService(context.database, context.workflow);
          const batch = questions.repository.get(input.requestId);
          if (batch.runId !== runId) {
            throw new FactoryError({ code: "question_request_mismatch", message: "Question batch belongs to another run" });
          }
          const saved = questions.submitAnswers({
            requestId: input.requestId,
            answers: input.answers,
            ...(input.actorId ? { actorId: input.actorId } : {}),
          });
          wakeWorker();
          return saved;
        },
      },
    }),
  });

  dependencies.onStarted?.({
    url: running.url,
    workerEnabled: withWorker,
    dashboardFiles: running.dashboard?.files.length ?? 0,
    endpoints: running.dashboard?.endpoints ?? [],
  });

  let finish!: () => void;
  const stopped = new Promise<void>((resolveWait) => {
    finish = resolveWait;
  });
  const handleSignal = (): void => {
    stopWorker();
    finish();
  };
  process.once("SIGINT", handleSignal);
  process.once("SIGTERM", handleSignal);
  running.server.once("close", handleSignal);
  options.signal?.addEventListener("abort", handleSignal, { once: true });

  try {
    const workerLoop = (async (): Promise<void> => {
      if (!withWorker) return;
      while (!stopping) {
        try {
          await runPass();
        } catch (error) {
          if (!(error instanceof FactoryError && error.code === "factory_locked")) {
            runtime.stderr(JSON.stringify({ warning: "ui_worker_pass_failed", message: error instanceof Error ? error.message : String(error) }));
          }
        }
        if (stopping) break;
        if (pendingWake) {
          pendingWake = false;
          continue;
        }
        await new Promise<void>((resolveSleep) => {
          wakeSleep = resolveSleep;
          timer = setTimeout(() => {
            wakeSleep = undefined;
            resolveSleep();
          }, everySeconds * 1000);
          timer.unref?.();
        });
      }
    })();

    await stopped;
    stopWorker();
    await workerLoop;
  } finally {
    process.removeListener("SIGINT", handleSignal);
    process.removeListener("SIGTERM", handleSignal);
    running.server.removeListener("close", handleSignal);
    options.signal?.removeEventListener("abort", handleSignal);
    stopWorker();
    await running.close().catch(() => undefined);
  }
}
