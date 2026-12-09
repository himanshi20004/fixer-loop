import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { applyDiscount } from '../src/cart.js';

describe('applyDiscount', () => {
  it('computes discounted item prices and total', () => {
    const cart = { items: [{ name: 'Book', price: 20 }, { name: 'Pen', price: 10 }] };
    const discounted = applyDiscount(cart, 10);
    assert.equal(discounted.total, 27);
    assert.deepEqual(discounted.items.map((i) => i.price), [18, 9]);
  });

  it('does not mutate the original cart or its item objects', () => {
    const original = { items: [{ name: 'Book', price: 100 }] };
    const tenOff = applyDiscount(original, 10);
    const twentyOff = applyDiscount(original, 20);

    assert.equal(original.items[0].price, 100);
    assert.equal(original.total, undefined);
    assert.equal(tenOff.total, 90);
    assert.equal(twentyOff.total, 80);
  });
});
