import assert from 'node:assert/strict';
import test from 'node:test';
import { htmlToPlainText } from '../src/core/notebook-export.js';
import { deleteNote, putNote } from '../src/core/notebook-store.js';

test('TXT 代码块保留编辑器中的换行和缩进', (t) => {
  const text = (nodeValue) => ({ nodeType: 3, nodeValue });
  const br = { nodeType: 1, tagName: 'BR', childNodes: [] };
  const pre = {
    nodeType: 1,
    tagName: 'PRE',
    childNodes: [text('first'), br, text('  second'), br, text('third')]
  };
  globalThis.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 };
  globalThis.DOMParser = class {
    parseFromString() { return { body: { childNodes: [pre] } }; }
  };
  t.after(() => {
    delete globalThis.Node;
    delete globalThis.DOMParser;
  });
  const result = htmlToPlainText('<pre>first<br>  second<br>third</pre>', { codeIndent: '    ' });
  assert.equal(result, 'first\n      second\n    third');
});

// 只模拟笔记版本校验所需的单事务请求，浏览器的锁和调度在 Chrome 中另行验证。
function useNoteStore(t) {
  const notes = new Map();
  function request(result) {
    const req = { result };
    queueMicrotask(() => req.onsuccess?.());
    return req;
  }
  const store = {
    get(key) { return request(notes.get(key)); },
    getKey(key) { return request(notes.has(key) ? key : undefined); },
    delete(key) { notes.delete(key); },
    put(note) { notes.set(note.id, note); },
    add(note) {
      assert.ok(!notes.has(note.id));
      notes.set(note.id, note);
    }
  };
  const db = {
    close() { notes.clear(); },
    transaction() {
      const tx = { objectStore: () => store };
      setImmediate(() => tx.oncomplete());
      return tx;
    }
  };
  globalThis.indexedDB = { open: () => request(db) };
  t.after(() => {
    db.onversionchange();
    delete globalThis.indexedDB;
  });
  return notes;
}

test('笔记导入、修改、删除按已保存的版本判断冲突，保留两处编辑', async (t) => {
  const notes = useNoteStore(t);
  const initial = await putNote({ id: 'one', title: '原文', updatedAt: 10 });
  const imported = await putNote({ ...initial, title: '导入' });
  assert.notEqual(imported.id, initial.id);
  assert.equal(notes.get(initial.id).title, '原文');

  const local = await putNote({ ...initial, title: '修改' }, { expectedUpdatedAt: initial.updatedAt });
  assert.equal(local.id, initial.id);
  assert.ok(local.updatedAt > initial.updatedAt);
  const copy = await putNote({ ...initial, title: '另一窗口' }, { expectedUpdatedAt: initial.updatedAt });
  assert.notEqual(copy.id, initial.id);
  assert.equal(notes.get(copy.id).title, '另一窗口');
  assert.equal(await deleteNote(initial.id, initial.updatedAt), false);
  assert.equal(notes.get(initial.id).title, '修改');
  assert.equal(await deleteNote(local.id, local.updatedAt), true);
  const rescued = await putNote(local, { expectedUpdatedAt: local.updatedAt });
  assert.notEqual(rescued.id, local.id);
  assert.equal(notes.has(local.id), false);
  assert.equal(notes.size, 3);
});
