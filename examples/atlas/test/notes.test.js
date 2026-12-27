import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNote, findNotes, removeActive, restore, starter, wordCount } from '../renderer/notes.js';

test('a notebook round trip preserves the selected note, blank lines and Unicode', () => {
  const book = createNote(starter(1_000_000_000), 'new', 1_000_000_001);
  book.notes[0].body = 'Café\n\n湖の上  ☼';
  const restored = restore(JSON.stringify(book));
  assert.deepEqual(restored, book);
  assert.equal(restored.active, 'new');
  assert.equal(wordCount(restored.notes[0].body), 3);
  assert.equal(wordCount('   \n '), 0);
});

test('search combines title and body terms while keeping pinned entries first', () => {
  const book = createNote(starter(1_000_000_000), 'draft', 1_000_000_001);
  book.notes[0].title = 'Trail Café';
  book.notes[0].body = 'Sunset views';
  assert.deepEqual(
    findNotes(book, 'sunSET  Trail').map((n) => n.id),
    ['headland', 'draft'],
  );
  assert.equal(findNotes(book, 'cafe\u0301')[0].id, 'draft');
  assert.deepEqual(findNotes(book, 'not-present'), []);
  assert.equal(book.notes[0].id, 'draft');
});

test('deleting the active note always leaves a valid selection, including an empty notebook', () => {
  let book = starter();
  const count = book.notes.length;
  for (let i = 0; i < count; i++) {
    const old = book.active;
    book = restore(JSON.stringify(removeActive(book)));
    assert.ok(!book.notes.some((note) => note.id === old));
  }
  assert.equal(book.active, null);
  assert.equal(createNote(book, 'fresh').active, 'fresh');
});

test('malformed local data is rejected before it can replace a notebook', () => {
  const book = starter();
  const first = book.notes[0];
  for (const broken of [
    { ...book, version: 2 },
    { ...book, active: 'missing' },
    { ...book, notes: [first, first] },
    { ...book, notes: [{ ...first, updated: null }] },
  ])
    assert.throws(() => restore(JSON.stringify(broken)));
});
