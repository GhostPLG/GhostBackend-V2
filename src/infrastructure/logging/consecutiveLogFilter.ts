export const createConsecutiveLogFilter = (
  log: (message: string) => void = (message) => console.log(message)
): ((key: string, message: string) => void) => {
  let lastKey: string | undefined;
  let suppressedCount = 0;
  let idleTimer: NodeJS.Timeout | undefined;

  const flush = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = undefined;
    if (lastKey && suppressedCount > 0) {
      log(`[log] suppressed ${suppressedCount} repeated message(s) for ${lastKey}`);
    }
    lastKey = undefined;
    suppressedCount = 0;
  };
  const scheduleFlush = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(flush, 1500);
    idleTimer.unref();
  };

  return (key, message) => {
    if (lastKey === key) {
      suppressedCount += 1;
      scheduleFlush();
      return;
    }

    flush();
    lastKey = key;
    log(message);
    scheduleFlush();
  };
};
