import { createNote, findNotes, removeActive, restore, starter, storageKey, wordCount } from './notes.js';

const byId = (id) => document.getElementById(id);
const list = byId('notes');
const search = byId('search');
const title = byId('title');
const body = byId('body');
const pin = byId('toggle-pin');
const remove = byId('delete-note');
const dialog = document.querySelector('dialog');
const status = byId('save-status');
const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const longDate = new Intl.DateTimeFormat(undefined, { month: 'long', day: 'numeric', year: 'numeric' });
const modifier = navigator.platform.includes('Mac') ? '⌘' : 'Ctrl';
byId('shortcut').textContent = modifier + ' K';
byId('new-note').title = 'New note (' + modifier + ' N)';

let temporary = import.meta.hot?.data.temporary ?? false;
function load() {
  try {
    const raw = localStorage.getItem(storageKey);
    if (raw !== null) return restore(raw);
  } catch {
    // Preserve damaged storage and let people try the app without overwriting it.
    temporary = true;
  }
  return starter();
}
let book = import.meta.hot?.data.book ?? load();
const current = () => book.notes.find((note) => note.id === book.active);

function persist() {
  if (!temporary) {
    try {
      localStorage.setItem(storageKey, JSON.stringify(book));
    } catch {
      temporary = true;
    }
  }
  status.toggleAttribute('data-temporary', temporary);
  status.querySelector('span').textContent = temporary ? 'Session only' : 'Saved locally';
  status.title = temporary
    ? 'Local storage is unavailable. Edits last until this page closes.'
    : 'Saved to this profile at this address.';
}

function renderList() {
  const notes = findNotes(book, search.value);
  const rows = document.createDocumentFragment();
  for (const note of notes) {
    const row = byId('row').content.firstElementChild.cloneNode(true);
    row.dataset.id = note.id;
    row.setAttribute('aria-current', String(note.id === book.active));
    row.querySelector('svg').toggleAttribute('hidden', !note.pinned);
    row.querySelector('strong').textContent = note.title.trim() || 'Untitled';
    row.querySelector('.snippet').textContent = note.body.trim().slice(0, 100) || 'Blank note';
    row.querySelector('time').textContent = shortDate.format(note.updated);
    rows.append(row);
  }
  if (!notes.length) {
    const message = document.createElement('p');
    message.textContent = book.notes.length ? 'No matching notes.' : 'No notes yet.';
    rows.append(message);
  }
  byId('total').textContent = String(notes.length);
  list.replaceChildren(rows);
}

function updateDetails(note) {
  const words = wordCount(note.body);
  byId('word-count').textContent = words === 1 ? '1 word' : words + ' words';
  byId('updated').textContent = longDate.format(note.updated);
  pin.title = note.pinned ? 'Unpin note' : 'Pin note';
  pin.setAttribute('aria-pressed', String(note.pinned));
}

function render() {
  const note = current();
  document.querySelector('.paper').hidden = !note;
  byId('empty').hidden = !!note;
  pin.hidden = remove.hidden = !note;
  if (note) {
    title.value = note.title;
    body.value = note.body;
    updateDetails(note);
  }
  renderList();
  persist();
}

function write() {
  const note = current();
  note.title = title.value;
  note.body = body.value;
  note.updated = Date.now();
  updateDetails(note);
  renderList();
  persist();
}

function add() {
  book = createNote(book);
  document.body.dataset.pane = 'editor';
  search.value = '';
  render();
  title.focus();
}

function showList() {
  document.body.dataset.pane = 'list';
  search.focus();
  search.select();
}

const listeners = new AbortController();
function listen(element, event, callback) {
  element.addEventListener(event, callback, { signal: listeners.signal });
}
listen(byId('new-note'), 'click', add);
listen(byId('first-note'), 'click', add);
listen(byId('back-to-list'), 'click', showList);
listen(search, 'input', renderList);
listen(list, 'click', (event) => {
  const button = event.target.closest('button[data-id]');
  if (!button) return;
  book.active = button.dataset.id;
  document.body.dataset.pane = 'editor';
  render();
  body.focus();
});
listen(title, 'input', write);
listen(body, 'input', write);
listen(title, 'keydown', (event) => {
  if (event.key === 'Enter' && !event.isComposing) {
    event.preventDefault();
    body.focus();
  }
});
listen(pin, 'click', () => {
  const note = current();
  note.pinned = !note.pinned;
  updateDetails(note);
  renderList();
  persist();
});
listen(remove, 'click', () => {
  byId('delete-summary').textContent =
    '“' + (current().title.trim() || 'Untitled') + '” will be removed from this notebook.';
  dialog.showModal();
});
listen(byId('cancel'), 'click', () => dialog.close());
listen(byId('confirm-delete'), 'click', () => {
  dialog.close();
  book = removeActive(book);
  search.value = '';
  render();
  (book.active ? body : byId('first-note')).focus();
});
listen(document, 'keydown', (event) => {
  if (event.isComposing || dialog.open) return;
  if (event.key === 'Escape' && document.activeElement === search) {
    event.preventDefault();
    search.value = '';
    renderList();
    document.body.dataset.pane = 'editor';
    (book.active ? body : byId('first-note')).focus();
  }
  if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
  if (event.key.toLowerCase() === 'k') {
    event.preventDefault();
    showList();
  }
  if (event.key.toLowerCase() === 'n') {
    event.preventDefault();
    add();
  }
});

render();
if (import.meta.hot) {
  import.meta.hot.accept();
  import.meta.hot.dispose((data) => {
    data.book = book;
    data.temporary = temporary;
    listeners.abort();
  });
}
