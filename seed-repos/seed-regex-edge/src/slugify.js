/**
 * Convert an arbitrary string into a URL-safe lowercase slug.
 * @param {string} input
 * @returns {string}
 */
export function slugify(input) {
  if (typeof input !== 'string') {
    throw new TypeError('input must be a string');
  }
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '-');
}
