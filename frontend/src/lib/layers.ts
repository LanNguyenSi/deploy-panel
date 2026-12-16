// Stack of the modal layers that react to the keyboard (the mobile drawer and
// the confirm dialog). Both listen on the document or window, so with two open
// at once every key press would reach both; each asks isTopLayer() first and
// only the topmost one acts. A higher rank always wins, whatever opened first
// (a confirm dialog is above the drawer); equal ranks go to the later opener.

export const LAYER_DRAWER = 1;
export const LAYER_DIALOG = 2;

export interface Layer {
  rank: number;
}

const layers: Layer[] = [];
const closedListeners = new Set<() => void>();

export function openLayer(rank: number): Layer {
  const layer: Layer = { rank };
  layers.push(layer);
  return layer;
}

export function isTopLayer(layer: Layer): boolean {
  const top = layers.reduce<Layer | null>((best, l) => (best === null || l.rank >= best.rank ? l : best), null);
  return top === layer;
}

// Removes the layer, then tells every subscriber, so a layer that is topmost
// again can take focus back from whatever the closed one left it on.
export function closeLayer(layer: Layer): void {
  const i = layers.indexOf(layer);
  if (i === -1) return;
  layers.splice(i, 1);
  closedListeners.forEach((fn) => fn());
}

export function onLayerClosed(fn: () => void): () => void {
  closedListeners.add(fn);
  return () => closedListeners.delete(fn);
}
