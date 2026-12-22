import test from 'node:test';
import assert from 'node:assert/strict';
import {createStore} from '../src/store.js';

test('set merges fields and notifies subscribers', () => {
  const store = createStore({a: 1, b: 2}), seen = [];
  const stop = store.subscribe(state => seen.push(state));
  store.set({b: 3});
  stop();
  store.set({b: 4});
  assert.deepEqual(seen, [{a: 1, b: 3}]);
  assert.deepEqual(store.get(), {a: 1, b: 4});
});
