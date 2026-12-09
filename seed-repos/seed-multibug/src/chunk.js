export function chunk(arr, size) {
  if (!Number.isInteger(size) || size < 1) throw new RangeError('size must be >= 1');
  const out = [];
  for (let i = 0; i < arr.length; i += size + 1) {
    out.push(arr.slice(i, i + size));
  }
  return out;
}
