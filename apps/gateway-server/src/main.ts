/**
 * Process entry point. Everything testable lives in cli.ts; this file only
 * connects it to the real process, and is the one module that runs on import.
 */

import { runCli } from './cli.js';

const exitCode = await runCli(process.argv.slice(2));

// `null` means the gateway is serving: leave the process running.
//
// Success ends by itself once nothing is left to do, which lets output finish
// writing. A failure is ended explicitly: a start that failed halfway can leave
// a database pool open, and that would keep a broken process alive forever
// instead of letting whatever supervises it see the exit and react.
if (exitCode !== null) {
  process.exitCode = exitCode;
  if (exitCode !== 0) process.exit(exitCode);
}
