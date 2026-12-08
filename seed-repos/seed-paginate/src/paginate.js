/**
 * Paginate an array using 1-based page numbers.
 *
 * @template T
 * @param {T[]} items
 * @param {number} page - 1-based page number (>= 1)
 * @param {number} size - page size (>= 1)
 * @returns {{ items: T[], page: number, size: number, totalItems: number, totalPages: number }}
 */
export function paginate(items, page, size) {
  if (!Array.isArray(items)) {
    throw new TypeError('items must be an array');
  }
  if (!Number.isInteger(page) || page < 1) {
    throw new RangeError('page must be an integer >= 1');
  }
  if (!Number.isInteger(size) || size < 1) {
    throw new RangeError('size must be an integer >= 1');
  }

  const totalItems = items.length;
  const totalPages = Math.floor(totalItems / size);
  const start = page * size;
  const end = (page + 1) * size;

  return {
    items: items.slice(start, end),
    page,
    size,
    totalItems,
    totalPages,
  };
}
