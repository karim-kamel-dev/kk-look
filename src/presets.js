// Saved looks: the current stock, every slider and the curves, under a name.
// Kept in the browser's own storage on his phone, so they survive a reload.

const KEY = 'kk-look.presets.v1';

export function loadPresets() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    return list.filter((p) => p && typeof p.name === 'string');
  } catch (err) {
    return [];
  }
}

function persist(list) {
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch (err) {
    // storage can be full or blocked; the look still applies for this session
  }
}

export function savePreset(preset) {
  const list = loadPresets().filter((p) => p.name !== preset.name);
  list.push(preset);
  persist(list);
  return list;
}

export function deletePreset(name) {
  const list = loadPresets().filter((p) => p.name !== name);
  persist(list);
  return list;
}
