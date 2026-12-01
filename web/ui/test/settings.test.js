// node --test web/ui/test/*.test.js  —  the settings store : defaults, round trip through storage, the
// shared player name (the Online panel's key, ctr-online.name, NAME_LEN 9), a blocked storage.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULT_GAMEPAD, DEFAULT_KEYBOARD, DEFAULT_KEYBOARD_LEFT, DEFAULT_KEYBOARD_RIGHT, bind } from '../src/lib/mappings.js'
import { NAMES } from '../src/lib/names.js'
import { DEFAULT_DEVICE, DEFAULT_VOLUME, GUEST_DEVICE_KEY, KEYS, NAME_LEN, TOUCH_HOLD_MS, cleanName, createSettings } from '../src/lib/settings.js'

const memory = (init = {}) => {
  const m = new Map(Object.entries(init))
  return { map: m, getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }
}

const TOUCH_DEFAULTS = { autoStart: true, touchMode: 'auto', touchLayout: 'e', touchHold: true, touchHoldMs: 800, touchSize: 'm', touchSlideMs: 300, touchRockPx: 9, touchSlideHoldMs: 500, touchSteer: 'medium', touchCue: true, touchRetapMs: 250, touchAutoBoost: true, touchBuffer: true, touchSwipeSlide: false, touchLateLock: true, touchLandHold: true, touchSoftEnd: true, touchHopDown: false, touchLinear: false, touchFollow: false, touchSound: true, touchCustom: null, touchTutorial: null }

test('defaults on an empty storage : a random name, drawn once and stored', () => {
  const storage = memory()
  const s = createSettings(storage, { random: () => 0 }).get()
  assert.deepEqual(s, { name: NAMES[0], volume: DEFAULT_VOLUME, muted: false, unlockAll: true, keyboard: DEFAULT_KEYBOARD, gamepad: DEFAULT_GAMEPAD, duo: false, keyboardLeft: DEFAULT_KEYBOARD_LEFT, keyboardRight: DEFAULT_KEYBOARD_RIGHT, device: DEFAULT_DEVICE, ...TOUCH_DEFAULTS, gameLanguage: 'auto' })
  assert.equal(storage.map.get(KEYS.name), NAMES[0]) // Online reads this key
  assert.equal(createSettings(storage, { random: () => 0.99 }).get().name, NAMES[0]) // not drawn again
})

test('an empty stored name (a page from before) gets a random one too', () => {
  const storage = memory({ 'ctr-online.name': '' })
  const name = createSettings(storage).get().name
  assert.ok(NAMES.includes(name), name)
  assert.equal(storage.map.get(KEYS.name), name)
})

test('who plays : per page key, cleaned, auto not written', () => {
  const storage = memory()
  const host = createSettings(storage)
  const guest = createSettings(storage, { deviceKey: GUEST_DEVICE_KEY })
  host.patch({ device: { mode: 'keyboard', pad: { id: 'x', nth: 0 } } })
  guest.patch({ device: { mode: 'gamepad', pad: { id: 'Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e Product: 0b13)', nth: 1 } } })
  assert.deepEqual(createSettings(storage).get().device, { mode: 'keyboard', pad: null })
  assert.deepEqual(createSettings(storage, { deviceKey: GUEST_DEVICE_KEY }).get().device, { mode: 'gamepad', pad: { id: 'Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e Product: 0b13)', nth: 1 } })
  host.patch({ device: { mode: 'nonsense' } })
  assert.deepEqual(host.get().device, DEFAULT_DEVICE)
  assert.equal(storage.map.has(KEYS.device), false)
  storage.map.set(KEYS.device, '{not json')
  assert.deepEqual(createSettings(storage).get().device, DEFAULT_DEVICE)
})

test('an existing Online name is kept (ctr-online.name, no migration)', () => {
  const storage = memory({ 'ctr-online.name': 'Kevin' })
  assert.equal(KEYS.name, 'ctr-online.name')
  assert.equal(createSettings(storage).get().name, 'Kevin')
})

test('round trip : every field survives a reload of the page', () => {
  const storage = memory()
  const a = createSettings(storage)
  const keyboard = bind(DEFAULT_KEYBOARD, 'cross', 22)
  const keyboardRight = bind(DEFAULT_KEYBOARD_RIGHT, 'start', 42)
  const touch = { autoStart: false, touchMode: 'minimal', touchLayout: 'c', touchHold: false, touchHoldMs: 1200, touchSize: 'l', touchSlideMs: 0, touchRockPx: 14, touchSlideHoldMs: 800, touchSteer: 'high', touchCue: false, touchRetapMs: 0, touchAutoBoost: false, touchBuffer: false, touchSwipeSlide: true, touchLateLock: false, touchLandHold: false, touchSoftEnd: false, touchHopDown: true, touchLinear: true, touchFollow: true, touchSound: false, touchCustom: null, touchTutorial: 'seen', gameLanguage: 'fr' }
  a.patch({ name: 'Crash', volume: 0.35, muted: true, unlockAll: false, keyboard, duo: true, keyboardRight, ...touch })
  const b = createSettings(storage).get()
  assert.deepEqual(b, { name: 'Crash', volume: 0.35, muted: true, unlockAll: false, keyboard, gamepad: DEFAULT_GAMEPAD, duo: true, keyboardLeft: DEFAULT_KEYBOARD_LEFT, keyboardRight, device: DEFAULT_DEVICE, ...touch })
  assert.equal(storage.map.has(KEYS.keyboardLeft), false)
  assert.equal(storage.map.has(KEYS.gamepad), false) // defaults are not written
  a.patch({ gameLanguage: 'klingon' })
  assert.equal(createSettings(storage).get().gameLanguage, 'auto')
  assert.equal(storage.map.has(KEYS.gameLanguage), false)
})

test('the name : NAME_LEN 9, printable ASCII, subscribers see the cleaned value', () => {
  assert.equal(NAME_LEN, 9)
  assert.equal(cleanName('Crash Bandicoot'), 'Crash Ban')
  assert.equal(cleanName('Coco 🦊é!'), 'Coco !')
  const s = createSettings(memory({ 'ctr-online.name': 'Coco' }))
  const seen = []
  const off = s.subscribe((v) => seen.push(v.name))
  s.patch({ name: 'Neo Cortex!' })
  off()
  s.patch({ name: 'Tiny' })
  assert.deepEqual(seen, ['Coco', 'Neo Corte'])
})

test('a storage that throws (private mode) : defaults, and setting still works in memory', () => {
  const boom = { getItem() { throw new Error('denied') }, setItem() { throw new Error('denied') }, removeItem() { throw new Error('denied') } }
  const s = createSettings(boom)
  assert.equal(s.get().volume, DEFAULT_VOLUME)
  s.patch({ volume: 0.1 })
  assert.equal(s.get().volume, 0.1)
})

test('start by itself and the touch controls : on / auto by default, defaults not written, nonsense cleaned', () => {
  const storage = memory()
  const a = createSettings(storage, { random: () => 0 })
  assert.deepEqual(TOUCH_DEFAULTS, { autoStart: true, touchMode: 'auto', touchLayout: 'e', touchHold: true, touchHoldMs: TOUCH_HOLD_MS.default, touchSize: 'm', touchSlideMs: 300, touchRockPx: 9, touchSlideHoldMs: 500, touchSteer: 'medium', touchCue: true, touchRetapMs: 250, touchAutoBoost: true, touchBuffer: true, touchSwipeSlide: false, touchLateLock: true, touchLandHold: true, touchSoftEnd: true, touchHopDown: false, touchLinear: false, touchFollow: false, touchSound: true, touchCustom: null, touchTutorial: null })
  for (const k of ['autoStart', 'touchMode', 'touchLayout', 'touchHold', 'touchHoldMs', 'touchSize', 'touchSlideMs', 'touchRockPx', 'touchSlideHoldMs', 'touchSteer', 'touchCue', 'touchRetapMs', 'touchAutoBoost', 'touchBuffer', 'touchSwipeSlide', 'touchLateLock', 'touchLandHold', 'touchSoftEnd', 'touchHopDown', 'touchLinear', 'touchFollow', 'touchSound', 'touchCustom', 'touchTutorial']) assert.equal(storage.map.has(KEYS[k]), false, k)
  a.patch({ touchMode: 'nonsense', touchLayout: 'z', touchHoldMs: 99999, touchSize: 'xl' })
  assert.deepEqual([a.get().touchMode, a.get().touchLayout, a.get().touchHoldMs, a.get().touchSize], ['auto', 'e', TOUCH_HOLD_MS.default, 'm'])
  storage.map.set(KEYS.touchHoldMs, '450')
  assert.equal(createSettings(storage).get().touchHoldMs, 450)
})
