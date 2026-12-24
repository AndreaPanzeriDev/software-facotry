import { createInterface } from "node:readline/promises";
import type { InputRequestRecord, QuestionAnswer } from "../persistence/input-requests.js";

export type BatchQuestionPrompter = (batch: InputRequestRecord) => Promise<QuestionAnswer[] | null>;

/** Terminal prompter used by `factory answer` and `factory work --interactive`. */
export function createTerminalBatchPrompter(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): BatchQuestionPrompter {
  return async (batch) => {
    const rl = createInterface({ input, output });
    try {
      const answers: QuestionAnswer[] = [];
      for (const question of batch.questions) {
        const details = [
          ...(question.context ? [`   Context: ${question.context}`] : []),
          ...(question.recommendedAnswer ? [`   Recommended: ${question.recommendedAnswer}`] : []),
          ...(question.options?.length ? [`   Options: ${question.options.join(" | ")}`] : []),
        ];
        const prompt = `[${question.id}] ${question.question}\n${details.length > 0 ? `${details.join("\n")}\n` : ""}   Your answer: `;
        const answer = (await rl.question(prompt)).trim();
        if (!answer) {
          output.write("Answer cannot be empty; skipping batch for now.\n");
          return null;
        }
        answers.push({ questionId: question.id, answer });
      }
      return answers;
    } catch {
      // EOF, Ctrl+C or closed input: keep the batch open in the database.
      return null;
    } finally {
      rl.close();
    }
  };
}
