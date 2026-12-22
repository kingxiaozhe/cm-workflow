import test from 'node:test';
import assert from 'node:assert/strict';
import {findContact} from '../src/contacts/find-contact.js';

test('finds by exact name', () => {
  assert.deepEqual(findContact([{name: 'a'}], 'a'), {name: 'a'});
  assert.equal(findContact([], 'a'), null);
});
