export function createSingleFlight() {
  let active;
  let activeKey;

  function run(operation, key = 'default') {
    if (active) {
      if (Object.is(activeKey, key)) return active;
      return active.catch(() => undefined).then(() => run(operation, key));
    }

    let current;
    current = Promise.resolve()
      .then(operation)
      .finally(() => {
        if (active === current) {
          active = undefined;
          activeKey = undefined;
        }
      });
    active = current;
    activeKey = key;
    return current;
  }

  return run;
}

export function isWhatsAppSocketOpen(socket) {
  return socket?.ws?.isOpen === true || socket?.ws?.readyState === 1;
}

export function createRetryBackoff({
  initialDelayMs = 2_500,
  maxDelayMs = 5 * 60_000,
  jitter = 0.25,
  random = Math.random
} = {}) {
  let retries = 0;
  return {
    next() {
      const ceiling = Math.min(maxDelayMs, initialDelayMs * (2 ** Math.min(retries++, 10)));
      return Math.floor(ceiling * (1 - jitter + random() * 2 * jitter));
    },
    reset() {
      retries = 0;
    },
    get retries() {
      return retries;
    }
  };
}
