// Retrying a file operation through the brief errors a virus scan or an
// installer's file work causes. Free of Electron, so modules the tests load
// directly can use it.

/** File errors a virus scan or an installer's file work holds for a moment. */
export const TRANSIENT_FILE_ERRORS = new Set(["EBUSY", "EPERM", "EACCES", "EAGAIN"]);
const FILE_RETRIES = 3;
const FILE_RETRY_MS = 100;

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Runs `op`, trying again a few times while it fails with a transient file error. */
export function withFileRetries<T>(op: () => T): T {
  for (let attempt = 0; ; attempt++) {
    try {
      return op();
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (attempt < FILE_RETRIES && code && TRANSIENT_FILE_ERRORS.has(code)) {
        pause(FILE_RETRY_MS);
        continue;
      }
      throw e;
    }
  }
}
