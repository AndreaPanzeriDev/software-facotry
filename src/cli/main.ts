#!/usr/bin/env node
import { runCli } from "./app.js";

const exitCode = await runCli(process.argv.slice(2), {
  cwd: process.cwd(),
  env: process.env,
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
});
process.exitCode = exitCode;
