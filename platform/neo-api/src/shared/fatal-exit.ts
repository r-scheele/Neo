/**
 * Node 24 can hang for ever in process.exit() and after an uncaught error (nodejs/node#64274, fixed in 26.15.1),
 * and a hung process is never restarted. A failed start therefore ends by itself, with status 1, once nothing is
 * open any more. A server that has started, or a failed start that still holds something open, is killed.
 */
export function endOnFatalError(hasStarted: () => boolean): void {
  process.on("uncaughtException", (error) => {
    process.exitCode = 1;
    try { console.error(error); }
    finally {
      if (hasStarted()) end();
      else setTimeout(end, 5_000).unref();
    }
  });
}

function end(): void {
  process.kill(process.pid, "SIGKILL");
  process.exit(1); // Last resort. The server is not meant to be PID 1: it cannot kill itself there and could still hang.
}
