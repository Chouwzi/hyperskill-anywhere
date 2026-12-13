#!/usr/bin/env node
import { runCli } from './commands';

void runCli(process.argv.slice(2)).then((outcome) => {
  process.exitCode = outcome.exitCode;
});
