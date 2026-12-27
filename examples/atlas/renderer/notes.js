export const storageKey = 'atlas.notes.v1';

export function starter(now = Date.now()) {
  const entries = [
    [
      'headland',
      'The north trail',
      'Take the footbridge just after the bend. From there, the path follows the stream until it disappears into a stand of firs.\n\nWe reached the ridge a little before sunset. For the last ten minutes the whole valley was gold.\n\nNext time, bring a thermos and leave an hour earlier. There’s a smaller trail to the west I’d like to follow.',
    ],
    [
      'kit',
      'Daypack checklist',
      'Water bottle and a light rain shell\nFolded map and compass\nA pencil that writes in the rain\nDried apricots, almonds and tea',
    ],
    [
      'dawn',
      'Before sunrise',
      'A thrush in the alder trees. Then a long pause, and a second bird answering from the other side of the lake.',
    ],
    [
      'books',
      'Books for the cabin',
      'A pocket guide to trees\nThe old collection of coastal maps\nA blank notebook for the next visitor',
    ],
    [
      'weekend',
      'Weekend plans',
      'Meet at the little bakery at nine. Pick up lunch for the train, then walk from the last stop down to the shore.',
    ],
  ];
  return {
    version: 1,
    active: entries[0][0],
    notes: entries.map(([id, title, body], index) => ({
      id,
      title,
      body,
      pinned: index === 0,
      updated: now - index * 86_400_000,
    })),
  };
}

export function restore(raw) {
  const book = JSON.parse(raw);
  const ids = new Set();
  if (book?.version !== 1 || !Array.isArray(book.notes)) throw new Error('Unknown notebook format');
  for (const note of book.notes) {
    if (
      !note ||
      typeof note.id !== 'string' ||
      !note.id ||
      ids.has(note.id) ||
      typeof note.title !== 'string' ||
      typeof note.body !== 'string' ||
      typeof note.pinned !== 'boolean' ||
      !Number.isSafeInteger(note.updated) ||
      Number.isNaN(new Date(note.updated).getTime())
    ) {
      throw new Error('Invalid note');
    }
    ids.add(note.id);
  }
  if (ids.size ? !ids.has(book.active) : book.active !== null) throw new Error('Invalid note selection');
  return book;
}

export function findNotes(book, query = '') {
  const words = query.normalize().toLowerCase().split(/\s+/).filter(Boolean);
  return book.notes
    .filter((note) => {
      const text = (note.title + '\n' + note.body).normalize().toLowerCase();
      return words.every((word) => text.includes(word));
    })
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updated - a.updated);
}

// A private HTTP preview may lack crypto.randomUUID.
function noteId() {
  return crypto.getRandomValues(new Uint32Array(4)).join('-');
}

export function createNote(book, id = noteId(), now = Date.now()) {
  const note = { id, title: '', body: '', updated: now, pinned: false };
  return { ...book, active: id, notes: [note, ...book.notes] };
}

export function removeActive(book) {
  const notes = book.notes.filter((note) => note.id !== book.active);
  return { ...book, active: findNotes({ notes })[0]?.id ?? null, notes };
}

export function wordCount(text) {
  return text.trim().split(/\s+/).filter(Boolean).length;
}
