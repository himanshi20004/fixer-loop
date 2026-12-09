/**
 * Return a new cart with percentage discount applied without mutating the input cart or items.
 * @param {{ items: Array<{ name: string, price: number }> }} cart
 * @param {number} percent
 */
export function applyDiscount(cart, percent) {
  if (percent < 0 || percent > 100) {
    throw new RangeError('percent must be between 0 and 100');
  }
  const factor = 1 - percent / 100;
  for (const item of cart.items) {
    item.price = Number((item.price * factor).toFixed(2));
  }
  cart.total = Number(cart.items.reduce((s, i) => s + i.price, 0).toFixed(2));
  return cart;
}
