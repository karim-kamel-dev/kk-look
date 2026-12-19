// Where an imported LUT lives between sessions.
//
// The bytes go into IndexedDB, not localStorage: a 65^3 LUT is close to a
// megabyte and localStorage is a few megabytes for the whole origin, so a
// second LUT would start failing to save. IndexedDB has room, and the id of the
// active LUT is a short string that can stay in localStorage.

const DB_NAME = 'kk-look';
const DB_VERSION = 1;
const STORE = 'luts';
const ACTIVE_KEY = 'kk-look.lut.active.v1';

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('no IndexedDB'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB refused to open'));
  });
  return dbPromise;
}

function run(mode, fn) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const store = tx.objectStore(STORE);
    let result;
    try {
      const req = fn(store);
      if (req) req.onsuccess = () => { result = req.result; };
    } catch (err) {
      reject(err);
      return;
    }
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error || new Error('storage failed'));
    tx.onabort = () => reject(tx.error || new Error('storage aborted'));
  }));
}

export async function putLut(record) {
  try {
    await run('readwrite', (store) => store.put(record));
    return true;
  } catch (err) {
    return false;
  }
}

export async function getLut(id) {
  if (!id) return null;
  try {
    const rec = await run('readonly', (store) => store.get(id));
    return rec || null;
  } catch (err) {
    return null;
  }
}

export async function deleteLut(id) {
  if (!id) return false;
  try {
    await run('readwrite', (store) => store.delete(id));
    return true;
  } catch (err) {
    return false;
  }
}

export function getActiveLutId() {
  try {
    return localStorage.getItem(ACTIVE_KEY) || '';
  } catch (err) {
    return '';
  }
}

export function setActiveLutId(id) {
  try {
    if (id) localStorage.setItem(ACTIVE_KEY, id);
    else localStorage.removeItem(ACTIVE_KEY);
  } catch (err) {
    // blocked storage only costs the LUT after a reload
  }
}
