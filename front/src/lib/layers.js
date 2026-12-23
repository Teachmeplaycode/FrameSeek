import { useSyncExternalStore } from 'react'

// The interface is drawn in layers, the way a picture is built up in an image editor.
//
// The base is always there: paper, ink, type and hairlines. It has to work alone, and everything on
// it stays where it is when a layer is switched on. A layer only repeats, in its own way, something
// the base already says:
//   picture  the sculpture on the homepage, the cited frames beside an answer
//   raster   dots for what has not been looked at yet
//   mark     the one light colour, for what has been found
//   motion   how things arrive
//
// The stylesheet of a layer is styles/layers/<id>.css, with every rule under :root[data-layers~='<id>'].
export const LAYERS = ['picture', 'raster', 'mark', 'motion']
const DEFAULT_LAYERS = []
const KEY = 'frameseek.layers'
const CHANGED = 'frameseek:layers'

const known = (ids) => LAYERS.filter((id) => ids.includes(id))

function stored() {
  try {
    const saved = localStorage.getItem(KEY)
    return saved === null ? DEFAULT_LAYERS : known(saved.split(' '))
  } catch {
    return DEFAULT_LAYERS
  }
}

const read = () => document.documentElement.dataset.layers || ''
const apply = (ids) => { document.documentElement.dataset.layers = known(ids).join(' ') }

apply(stored()) // before the first paint: main.jsx imports this first

export function setLayers(ids) {
  apply(ids)
  try {
    localStorage.setItem(KEY, read())
  } catch {
    // private mode: the choice lasts for this page only
  }
  window.dispatchEvent(new Event(CHANGED))
}

const subscribe = (onChange) => {
  window.addEventListener(CHANGED, onChange)
  return () => window.removeEventListener(CHANGED, onChange)
}

/** The layers that are on, bottom to top. */
export const useLayers = () => useSyncExternalStore(subscribe, read).split(' ').filter(Boolean)
export const useLayer = (id) => useLayers().includes(id)
