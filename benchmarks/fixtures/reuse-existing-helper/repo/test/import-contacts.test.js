import test from 'node:test';
import assert from 'node:assert/strict';
import {importContacts} from '../src/index.js';

test('imports contacts with quoted fields', () => {
  assert.deepEqual(importContacts('name,phone\n"李, 雷",138 0000\n,1\n'), [{name: '李, 雷', phone: '1380000'}]);
});
