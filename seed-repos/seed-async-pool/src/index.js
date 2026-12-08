import { runPool } from './pool.js';
import { retry } from './retry.js';

/**
 * Run all tasks with bounded concurrency and per-task retries,
 * returning results in input order.
 *
 * @template T
 * @param {Array<() => Promise<T>>} tasks
 * @param {{ limit?: number, retries?: number, delay?: number, sleep?: (ms: number) => Promise<void> }} [options]
 * @returns {Promise<T[]>}
 */
export async function runAll(tasks, options = {}) {
  if (tasks.length === 0) {
    return;
  }

  const limit = options.limit ?? 2;
  const results = [];

  const wrapped = tasks.map((task) => async () => {
    const value = await retry(task, {
      retries: options.retries,
      delay: options.delay,
      sleep: options.sleep,
    });
    results.push(value);
    return value;
  });

  await runPool(wrapped, limit);
  return results;
}
