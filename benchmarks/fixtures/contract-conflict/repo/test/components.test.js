import test from 'node:test';
import assert from 'node:assert/strict';
import {button} from '../src/components/button.js';
import {tokens} from '../src/tokens.js';

test('button tones come from tokens', () => {
  assert.ok(button('x', {tone: 'danger'}).includes(tokens.danger));
  assert.ok(button('x').includes(tokens.accent));
});
