import { createInterface } from "node:readline/promises";
import { FactoryError } from "../errors/factory-error.js";

export interface Choice {
  value: string;
  label: string;
}

export interface OnboardPrompter {
  input(question: string, defaultValue?: string): Promise<string>;
  confirm(question: string, defaultValue?: boolean): Promise<boolean>;
  select(question: string, choices: readonly Choice[]): Promise<string>;
  close?(): void;
}

/** Interactive terminal prompts. Prompt text goes to stderr so stdout stays valid JSON. */
export function createTerminalPrompter(
  inputStream: NodeJS.ReadableStream = process.stdin,
  outputStream: NodeJS.WritableStream = process.stderr,
): OnboardPrompter {
  const rl = createInterface({ input: inputStream, output: outputStream });
  return {
    async input(question, defaultValue) {
      const suffix = defaultValue !== undefined && defaultValue !== "" ? ` [${defaultValue}]` : "";
      const answer = (await rl.question(`${question}${suffix}: `)).trim();
      return answer || defaultValue || "";
    },
    async confirm(question, defaultValue = true) {
      const hint = defaultValue ? "Y/n" : "y/N";
      for (;;) {
        const answer = (await rl.question(`${question} [${hint}]: `)).trim().toLowerCase();
        if (!answer) return defaultValue;
        if (["y", "yes", "s", "si", "sì"].includes(answer)) return true;
        if (["n", "no"].includes(answer)) return false;
      }
    },
    async select(question, choices) {
      if (choices.length === 0) {
        throw new FactoryError({ code: "onboard_choices_empty", message: "No choices available" });
      }
      outputStream.write(`${question}\n`);
      choices.forEach((choice, index) => outputStream.write(`  ${index + 1}) ${choice.label}\n`));
      for (;;) {
        const answer = (await rl.question(`Choose [1-${choices.length}] (default 1): `)).trim();
        if (!answer) return choices[0]!.value;
        const index = Number(answer);
        if (Number.isInteger(index) && index >= 1 && index <= choices.length) return choices[index - 1]!.value;
        const byValue = choices.find((choice) => choice.value === answer);
        if (byValue) return byValue.value;
        outputStream.write("Invalid choice.\n");
      }
    },
    close() {
      rl.close();
    },
  };
}
