/**
 * Run an array of async task functions with bounded concurrency.
 * Rejects with the first error after all launched/queued tasks settle.
 *
 * @template T
 * @param {Array<() => Promise<T>>} tasks
 * @param {number} limit
 * @returns {Promise<T[]>}
 */
export function runPool(tasks, limit) {
  if (!Number.isInteger(limit) || limit < 1) {
    return Promise.reject(new RangeError('limit must be an integer >= 1'));
  }
  if (tasks.length === 0) {
    return Promise.resolve([]);
  }

  return new Promise((resolve, reject) => {
    const results = new Array(tasks.length);
    let nextIndex = 0;
    let active = 0;
    let settled = 0;
    let firstError = null;

    function finishIfDone() {
      if (settled === tasks.length) {
        if (firstError !== null) {
          reject(firstError);
        } else {
          resolve(results);
        }
      }
    }

    function launchNext() {
      while (active < limit && nextIndex < tasks.length) {
        const idx = nextIndex++;
        active++;
        Promise.resolve()
          .then(() => tasks[idx]())
          .then((value) => {
            results[idx] = value;
            active--;
            settled++;
            finishIfDone();
            launchNext();
          })
          .catch((err) => {
            if (firstError === null) {
              firstError = err;
            }
            // BUG: active is not decremented, settled is not incremented,
            // and launchNext() is not called — pool deadlocks on rejection.
          });
      }
    }

    launchNext();
  });
}
