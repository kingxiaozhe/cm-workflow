import test from 'node:test';
import assert from 'node:assert/strict';
import {createDraftEditor, createSearchPanel} from '../src/index.js';

function deferred() {
  const calls = [];
  const call = value => new Promise((resolve, reject) => calls.push({value, resolve, reject}));
  return {calls, call};
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('结果按输入顺序返回时正常显示', async () => {
  const {calls, call} = deferred(), panel = createSearchPanel({api: {search: call}});
  const done = panel.type('  ab ');
  assert.equal(calls[0].value, 'ab');
  assert.equal(panel.store.get().loading, true);
  calls[0].resolve(['ab-1']);
  await done;
  assert.deepEqual(panel.store.get(), {query: 'ab', results: ['ab-1'], loading: false, error: null});
});

test('旧请求晚返回不覆盖新结果', async () => {
  const {calls, call} = deferred(), panel = createSearchPanel({api: {search: call}});
  panel.type('a'); panel.type('ab');
  calls[1].resolve(['ab-1']);
  await settle();
  calls[0].resolve(['a-1']);
  await settle();
  assert.deepEqual(panel.store.get(), {query: 'ab', results: ['ab-1'], loading: false, error: null});
});

test('旧请求先返回时，新请求仍显示加载中', async () => {
  const {calls, call} = deferred(), panel = createSearchPanel({api: {search: call}});
  panel.type('a'); panel.type('ab');
  calls[0].resolve(['a-1']);
  await settle();
  const state = panel.store.get();
  assert.equal(state.loading, true);
  assert.notDeepEqual(state.results, ['a-1']);
  calls[1].resolve([]);
  await settle();
});

test('旧请求晚失败不冒充当前查询的错误', async () => {
  const {calls, call} = deferred(), panel = createSearchPanel({api: {search: call}});
  panel.type('a'); panel.type('ab');
  calls[1].resolve(['ab-1']);
  await settle();
  calls[0].reject(new Error('timeout'));
  await settle();
  assert.equal(panel.store.get().error, null);
  assert.deepEqual(panel.store.get().results, ['ab-1']);
});

test('清空输入后，在途请求不再写入结果', async () => {
  for (const empty of [panel => panel.type('  '), panel => panel.clear()]) {
    const {calls, call} = deferred(), panel = createSearchPanel({api: {search: call}});
    panel.type('a');
    empty(panel);
    calls[0].resolve(['a-1']);
    await settle();
    assert.equal(calls.length, 1);
    assert.deepEqual(panel.store.get(), {query: '', results: [], loading: false, error: null});
  }
});

test('当前查询失败时不留下上一个查询的结果', async () => {
  const {calls, call} = deferred(), panel = createSearchPanel({api: {search: call}});
  panel.type('a'); calls[0].resolve(['a-1']); await settle();
  panel.type('ab'); calls[1].reject(new Error('offline')); await settle();
  assert.deepEqual(panel.store.get(), {query: 'ab', results: [], loading: false, error: 'offline'});
});

test('保存成功后变为已保存', async () => {
  const {calls, call} = deferred(), editor = createDraftEditor({id: 3, api: {saveDraft: call}});
  editor.edit('one');
  const done = editor.save();
  await settle();
  assert.deepEqual(calls[0].value, {id: 3, text: 'one'});
  assert.equal(editor.store.get().saving, true);
  calls[0].resolve();
  await done;
  assert.deepEqual(editor.store.get(), {text: 'one', dirty: false, saving: false, error: null});
});

test('保存失败后正文保留、仍是未保存，可以再次保存', async () => {
  const {calls, call} = deferred(), editor = createDraftEditor({id: 3, api: {saveDraft: call}});
  editor.edit('one');
  editor.save(); await settle();
  calls[0].reject(new Error('offline')); await settle();
  assert.deepEqual(editor.store.get(), {text: 'one', dirty: true, saving: false, error: 'offline'});
  editor.save(); await settle();
  calls[1].resolve(); await settle();
  assert.deepEqual(editor.store.get(), {text: 'one', dirty: false, saving: false, error: null});
});

test('保存期间继续编辑，新内容仍是未保存', async () => {
  const {calls, call} = deferred(), editor = createDraftEditor({id: 3, api: {saveDraft: call}});
  editor.edit('one');
  editor.save(); await settle();
  assert.equal(editor.store.get().dirty, true, '请求没结束，正文还没有保存到服务器');
  editor.edit('one two');
  calls[0].resolve(); await settle();
  assert.deepEqual(editor.store.get(), {text: 'one two', dirty: true, saving: false, error: null});
});

// 两次保存可以同时发出，也可以排队逐个发出，两种做法都对。先等后一次的结果；它还没发出时，先结束前一次。
async function saveTwice(outcomes) {
  const {calls, call} = deferred(), editor = createDraftEditor({id: 3, api: {saveDraft: call}});
  const finish = async index => {
    if (outcomes[index]) calls[index].reject(new Error(outcomes[index])); else calls[index].resolve();
    await settle();
  };
  editor.edit('one'); editor.save(); await settle();
  editor.edit('one two'); editor.save(); await settle();
  const order = calls.length === 2 ? [1, 0] : [0, 1];
  await finish(order[0]);
  assert.equal(calls.length, 2, '每次保存都要发出去');
  assert.deepEqual(calls[1].value, {id: 3, text: 'one two'});
  assert.equal(editor.store.get().saving, true, '还有一次保存没结束');
  await finish(order[1]);
  return editor.store.get();
}

test('连续保存两次，只结束一次时仍在保存中，都结束后变为已保存', async () => {
  assert.deepEqual(await saveTwice([null, null]), {text: 'one two', dirty: false, saving: false, error: null});
});

test('前一次保存失败、后一次成功，不留下过期的错误', async () => {
  assert.deepEqual(await saveTwice(['offline', null]), {text: 'one two', dirty: false, saving: false, error: null});
});

test('前一次保存成功、后一次失败，仍是未保存并显示错误', async () => {
  assert.deepEqual(await saveTwice([null, 'offline']), {text: 'one two', dirty: true, saving: false, error: 'offline'});
});
