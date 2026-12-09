export function debounce(fn, waitMs, clock = globalThis) {
  let timer = null;
  return (...args) => {
    timer = clock.setTimeout(() => fn(...args), waitMs);
  };
}
