// The touch pad : fingers on the controls (layouts.js) → one PSX pad, as a pad would send it.
// Pure apart from the time it is given : TouchPad.svelte feeds the pointer events, the game pulls
// the packet once per input update (input-hook.js touch(), platform/native_input.c
// NativeInput_WebApplyTouchPad) and Share's guest page sends it (web/share/guest-page.js).
//
// Each finger is its own pointer (pointerId). What a finger presses (layouts.js's flags) :
//   - on a plain control : the control under it now — a finger slides from one onto the next ;
//   - started on the stick's zone : the stick, centred where it landed, for as long as it is down ;
//   - started on an `anchor` : that control's bits wherever it goes, plus a `boost` under it ;
//   - started in a `group` : the group's control under it, the last one when off them all.
// GO (`go`) passes through the held accelerator (hold.js) on the race layouts.
import { PSX_BIT as B } from '../guest-input.js'
import { createHold } from './hold.js'
import { fromSpec } from './custom.js'
import { dpadBits, hit, layout } from './layouts.js'

export const PAD_DIGITAL = 0x41
export const PAD_ANALOG = 0x73

const byte = (v) => Math.max(0, Math.min(255, Math.round(0x80 + v * 127)))

// « Turbo auto » taps a slide's first boost this long after the meter turns red : the game gives
// more the later in its red (14 frames : 128 at the first, 1792 at the last, VehPhysProc.c) and
// nothing after it — measured 2026-12-01 in a race : at the red's edge 128, at 330 ms 1408–1536,
// at 440 ms the red missed 3 times in 5
export const AUTO_BOOST_MS = 330
// E's right half : a move this long up or down is the item ; a touch moved this far is no hop nor
// slide (a thumb's tap drifts less : 30 px left a quarter of the swipes short, 12 px a tenth of
// the taps lost — the touch simulation, 2026-12-01)
export const SWIPE_PX = 18
// the brake on E's stick : a flick — straight down (20°) past 0.9 of the reach, there within this
// long of the thumb landing ; a thumb steering hard down braked 16 to 58 % of the time without it
export const BRAKE_FLICK_MS = 150
const BRAKE_CONE = Math.tan(Math.PI / 9)
// the start : a GO press in the countdown's last light (its last 1 000 ms) is held back until this
// long before GO — the game boosts a press 167 to 433 ms before GO and chokes one held longer
// (VehStuckProc.c)
export const START_AT_MS = 300
// E, `softEnd` : a touch kept this long on the right half during a slide lets the slide go (a
// boost's tap is 90 to 110 ms long, two thirds of them under 140)
export const SLIDE_END_MS = 250
// E, `lockLateMs` : a late lock ends this long after the tap — a hop lands 270 to 370 ms after it
// (16 to 22 of the game's input reads, measured in a race, 42b)
const LOCK_END_MS = 450
// E, `landHold` : how long a slide asked in the air may wait for the landing, at most
const LAND_HOLD_MS = 3000
// E, `follow` : the stick's centre is dragged once the thumb is this far past the reach
const FOLLOW = 1.15
// `steer.linear` : the stick the game needs for a share `u` of the full turn (VehPhysJoystick.c :
// nothing inside its dead zone, 48 of 127 ; a fifth of the turn at 95, three quarters at 126, the
// whole turn at 127 only) — the thumb's travel then turns the kart in proportion
const LINEAR_DEAD = 0.06
export const linearStick = (u) => {
  if (u < LINEAR_DEAD) return 0
  const d = u >= 0.865 ? 127 : u <= 0.2 ? 48 + (u * 47) / 0.2 : Math.min(126, 95 + ((u - 0.2) * 47) / 0.8)
  return d / 127
}

/**
 * @param {{ hold?: { delay?: number, enabled?: boolean } }} [opts]
 */
export function createTouchPad({ hold: holdOpts = {} } = {}) {
  let controls = []
  let kind = null
  let view = null
  let size = 'm'
  let custom = null // the spec of the layout « mine » (custom.js)
  let hasStick = false
  // a button tapped by the page itself (tap()) : Start, to pause the game under its own screens
  let pulse = 0
  let pulseUntil = 0
  const fingers = {} // pointerId → { start, last, x, y, ox, oy }
  const hold = createHold(holdOpts)
  let shown = false
  let racing = false
  let cross = false // the hold's Cross, at the last update
  let held = 'idle' // the hold's state, as last told (onHold)
  const holdLog = [] // { t, from, to, why } : the hold's last changes
  // what the player has done since resetDid(), for the first-race tutorial's cards (TouchTutorial
  // .svelte, the user 2026-11-19 : « détecter automatiquement si les trucs sont faits pour passer au
  // suivant ») : the race started, steered, GO's time pressed in ms, a slide (the game's), the item,
  // the brake, the look back
  const did = { start: false, steer: false, goMs: 0, slide: false, item: false, brake: false, look: false }
  let didAt = 0
  // what a finger pressed when it landed, until the next pull : a tap shorter than the game's input
  // update (~33 ms at 30 fps) still reaches it once
  let landed = 0
  let landedGo = false
  // the slide kept through a lift (session 42, the user : « lever le doigt puis recliquer pour
  // déclencher le boost sans arrêter le dérapage ») : the game ends a slide the frame its button
  // (R1) is let go, and a boost is a tap of L1 or R1 during it. A finger that lifts while holding R1
  // in a race leaves R1 held `slideMs` ms more ; touching a control with R1 again inside that time
  // taps L1 (the boost) and holds R1 on ; no touch → R1 let go, the slide ends.
  let slideUntil = 0
  let boostPending = false
  let boostUntil = 0
  // the rock (the user : « avec le haut du pouce je reste appuyé pour le slide, … j'abaisse le
  // pouce ») : one thumb is one touch point, but lowering it onto the screen moves that point down a
  // few mm (and widens the contact where the browser says so). A finger that started on an
  // `anchor` (R) and moves down `rockPx` from where it rests — or whose contact grows by half — taps
  // L1 (the boost) once ; raised back, it is armed again.
  // the held slide (the user : « après un temps ça fasse comme le hold, ça reste dessus ») : R
  // (an `anchor`) kept down `slideHoldMs` while the game says the kart slides locks R1 ; the thumb
  // can leave it. Locked, a tap on R taps L1 (the boost) ; two taps within 350 ms let it go (the
  // second one's R1 kept off) ; so do the brake, the menus and the game ending the slide.
  let slideLock = 'idle' // idle · pressing · held
  let slideTold = 'idle' // as last told (onSlide) : a double tap changes it between two pulls
  let slideSince = 0
  let lastRTap = -1e9
  let sliding = false
  let boostWindow = false
  // the slide from the stick (the user : « si on untap + tap ça le déclenche, si on est en train
  // d'être sur une direction ? En gardant la même direction / force ») : a steering thumb lifted
  // while turning leaves the stick where it was `retapMs` ms ; touching the zone again within it
  // starts the slide (R1, held while that thumb stays down) and the stick goes on from the same
  // direction and force — the new touch is not a new centre. Lifting it ends the slide.
  let stickMemo = null // { raw: [x, y] before the curve, until }
  const r1Elsewhere = () => {
    if (slideLock === 'held') return true
    for (const id in fingers) if (fingers[id].drift) return true
    return false
  }
  // E's right half (`gesture`, the user, 2026-11-16 : « le plus simple de jouer avec les 2 pouces
  // en étant concentré sur l'écran ») : a touch while GO is not held is GO (the hold) ; GO held,
  // a touch is a gesture — moved up = the item used forward (Up held with Circle : a potion is
  // thrown ahead), down = the item used behind (Down with Circle : a bomb rolls backward ; the game
  // reads the direction for those two only, VehPickupItem.c), a tap or 200 ms still = a hop (the
  // stick centred) or a hop and a slide (turning), the slide kept by the page while the game says
  // it slides, ended by the steering thumb lifted (the user, 2026-11-19 : the stick's whole range
  // doses the slide, into the turn tight, away wide — the centre ended it in b.29, so a thumb going
  // from one side to the other lost it) ; in a slide a touch = the boost.
  // `autoBoost` : the page taps the slide's first boost itself, AUTO_BOOST_MS into the meter's red ;
  // the second and third are the player's (the user, 2026-11-18 : « qu'une maîtrise du tactile puisse le
  // permettre aussi »).
  // The brake is the stick (a `brake` stick) flicked straight down : past 0.9 of its reach inside
  // 20° of the vertical, there within BRAKE_FLICK_MS of the thumb landing, until it comes back above
  // 0.6 or leaves 45° — a turn never brakes, nor does a slide, where the stick is the slide's angle. The stick itself being down, Square then
  // reverses once stopped (the game's Down + Square).
  // A boost tapped before the red is a failed boost in the game (the meter is emptied) : with
  // `bufferMs`, a tap in a slide outside the red waits that long for the red and is sent as it
  // starts — or as it was, when the red does not come.
  // `swipeSlide` (the user, 2026-11-19 : « slide gauche slide droite pour déclencher le dérapage … et
  // que ça déclenche en prio l'item si on a un item au lieu du saut ») : moved left or right, the
  // touch is the slide to that side — the stick put full that way until the game slides, then the
  // player's again (centred : the game's middle curve) ; a tap (lifted inside 200 ms) uses the item
  // when the kart holds one (the game's word, `item`), the hop then being the 200 ms still touch.
  // Such a slide ends on a steering thumb lifted only if one came down during it.
  // What a touch player loses to a pad (the lap driver's study, 2026-12-01), each its own option :
  // `lockLateMs` : the slide's full stick (turnLock) comes that long after the tap, not with it —
  // held from the tap, the kart turns all through the hop and starts the slide inside the corner —
  // and ends LOCK_END_MS after it ;
  // `landHold` : a slide asked in the air waits for the landing (the game's word, `air`), not 0.7 s
  // — a ramp's flight is longer ; the stick's lock still ends at 0.7 s, the thumb turns it itself ;
  // `softEnd` : the slide is let go without lifting the steering thumb — by the page once the third
  // boost is made (the game gives no fourth), by the player with a touch kept SLIDE_END_MS on the
  // right half ;
  // `hopDown` : the hop (or the slide's hop) starts when the thumb lands, not when it lifts — a
  // tap's length and its spread taken off a jump's timing ; an item's swipe then starts with a hop ;
  // `follow` : the stick's centre follows a thumb gone past the reach, so coming back is the same
  // move wherever the thumb has drifted.
  let eSlide = null // { since, seen, dir, thumb }
  let airborne = false
  let hasItem = false
  let r1Until = 0
  let circleUntil = 0
  let itemDir = 0 // Up or Down, held with the item's Circle
  let wasRed = false
  let boostWait = 0
  let boosts = 0
  let boostAt = null
  let lastStick = null
  let autoAt = 0 // the auto boost's time, in this red
  // the slide starts on the hop's landing frame only, with the stick past ~91 % (the game's
  // |stick| ≥ 116 of 127 ; measured : 0.90 hopped, 0.92 slid) — a thumb turning is rarely there :
  // R1 pressed while turning, the stick is put full that way until the game slides (0.7 s at most)
  let turnLock = null // { dir }
  let wasR1 = false
  let r1Since = 0
  let startArmed = false
  let wasGo = false
  let clock = 0 // the time of the read in progress (the brake's flick)
  const goLatched = () => hold.state === 'held' || hold.state === 'retouched'
  const hopOrSlide = (t, by = null) => {
    const v = lastStick ? Math.hypot(lastStick[0], lastStick[1]) : 0
    if (v >= 0.35) eSlide = { since: t, seen: false, turn: Math.sign(lastStick[0]), by }
    else r1Until = -1 // a hop : R1 for 100 ms from the next pull
  }
  const rocked = (f, y, w) => (y - f.restY > self.rockPx) || (w > 0 && f.restW > 0 && w > f.restW * 1.5)
  const self = {
    get controls() { return controls },
    get kind() { return kind },
    get hold() { return hold },
    get racing() { return racing },
    get shown() { return shown },
    /** Shown or not : hidden, the game gets nothing from it (the slot is left alone). */
    show(on) {
      shown = !!on
      if (!shown) self.release()
    },
    /** The layout for `kind` at this viewport (layouts.js) ; the fingers are let go. */
    place(k, v, s = size, spec = null) {
      if (k === kind && s === size && spec === custom && v && view && v.W === view.W && v.H === view.H && v.left === view.left && v.right === view.right && v.bottom === view.bottom && v.top === view.top) return false
      kind = k
      view = v
      size = s
      custom = spec
      controls = k === 'mine' ? fromSpec(spec, v, s) : layout(k, v, { size: s })
      hasStick = controls.some((c) => c.type === 'stick')
      self.release()
      return true
    },
    down(id, x, y, t = 0, w = 0) {
      const start = hit(controls, x, y)
      if (!start) return false
      fingers[id] = { start, last: start, x, y, ox: x, oy: y, restY: y, restW: w, rock: false, noR1: false, drift: false, raw: null, t0: t, mode: null }
      clock = t
      if (start.gesture) {
        if (!goLatched() || !racing) fingers[id].mode = 'go'
        // in a slide : in the red a boost at once ; outside it — or in a red whose boost the page
        // taps itself (autoAt) — the touch waits : moved up or down it is the item, lifted unmoved
        // the boost (none while the page's is still to come)
        else if (sliding || eSlide) {
          const atOnce = boostWindow && !autoAt
          fingers[id].mode = atOnce ? 'slide' : 'slideWait'
          fingers[id].auto = !!autoAt // this red's boost is the page's : the lift adds none
          if (atOnce) boostPending = true
        }
        else {
          fingers[id].mode = 'pending'
          // the hop at the contact — but a tap that would use the item (swipeSlide) waits for its lift
          if (self.hopDown && !(self.swipeSlide && hasItem)) { fingers[id].hopped = true; hopOrSlide(t, id) }
        }
        boostAt = { x, y }
        return true
      }
      if (start.type === 'stick' && stickMemo && t <= stickMemo.until) {
        const reach = start.reach * self.steer.reach
        fingers[id].ox = x - stickMemo.raw[0] * reach
        fingers[id].oy = y - stickMemo.raw[1] * reach
        fingers[id].drift = true
        stickMemo = null
        return true
      }
      stickMemo = null
      // R tapped while the slide's R1 is held from elsewhere (the stick's slide) : the boost
      if (start.anchor || start.boost) boostAt = { x, y }
      if (start.anchor && slideLock !== 'held' && r1Elsewhere()) {
        fingers[id].noR1 = true
        boostPending = true
        return true
      }
      if (start.anchor && slideLock === 'held') {
        if (t - lastRTap < 350) {
          // a double tap : the held slide let go, this finger's R1 too
          slideLock = 'idle'
          fingers[id].noR1 = true
          landed &= ~B.r1
          boostPending = false
          boostWait = 0
          boostUntil = 0
          lastRTap = -1e9
          return true
        }
        lastRTap = t
        boostPending = true
      }
      const r = self.read(id)
      landed |= r.bits
      landedGo = landedGo || r.go
      if (slideUntil && t <= slideUntil && (r.bits & B.r1)) {
        boostPending = true
        slideUntil = 0
      }
      return true
    },
    move(id, x, y, w = 0) {
      const f = fingers[id]
      if (!f) return false
      f.x = x
      f.y = y
      if (f.start.gesture && (f.mode === 'pending' || f.mode === 'slide' || f.mode === 'slideWait')) {
        const dx = x - f.ox
        const dy = y - f.oy
        if (f.mode === 'pending' && self.swipeSlide && (dx < -30 || dx > 30) && Math.abs(dx) > Math.abs(dy)) {
          f.mode = 'done'
          eSlide = { since: null, seen: false, dir: dx < 0 ? -1 : 1, thumb: false }
        } else if (Math.abs(dy) >= SWIPE_PX && (Math.abs(dy) >= Math.abs(dx) || !self.swipeSlide)) {
          f.mode = 'done'
          circleUntil = -1
          itemDir = dy < 0 ? B.up : B.down
          // (hopDown : the touch was the item's — the slide its contact asked is taken back)
          if (f.hopped && eSlide && !eSlide.seen && eSlide.by === id) eSlide = null
        } else if (Math.hypot(dx, dy) >= SWIPE_PX) f.moved = true
      }
      if (f.start.type === 'stick' && self.follow && !f.drift) {
        const reach = f.start.reach * self.steer.reach * FOLLOW
        const dx = x - f.ox
        const dy = y - f.oy
        const len = Math.hypot(dx, dy)
        if (len > reach) {
          f.ox += (dx / len) * (len - reach)
          f.oy += (dy / len) * (len - reach)
        }
      }
      if (f.start.anchor && self.rockPx > 0) {
        if (!f.rock && rocked(f, y, w)) {
          f.rock = true
          boostPending = true
        } else if (f.rock && y - f.restY < self.rockPx * 0.4 && !(w > 0 && f.restW > 0 && w > f.restW * 1.2)) {
          f.rock = false
        }
        // at rest the thumb drifts : where it rests follows it up (never down : that is the rock)
        if (!f.rock && y < f.restY) f.restY = y
      }
      return true
    },
    up(id, t = 0) {
      const f = fingers[id]
      if (!f) return false
      const r = self.read(id)
      if (f.start.gesture && f.mode === 'pending' && !f.moved && !f.hopped) {
        if (self.swipeSlide && hasItem && racing && t - f.t0 < 200) { circleUntil = -1; itemDir = 0 }
        else hopOrSlide(t)
      }
      if (f.start.gesture && f.mode === 'slideWait' && !f.moved && !f.auto && !f.ended && (sliding || eSlide)) boostPending = true
      // a steering thumb lifted while turning : the stick kept for a re-touch (not after a slide)
      if (f.start.type === 'stick' && !f.drift && self.retapMs > 0 && racing && f.raw && Math.hypot(f.raw[0], f.raw[1]) >= 0.4) {
        stickMemo = { raw: f.raw, out: r.stick, until: t + self.retapMs }
      }
      delete fingers[id]
      if (self.slideMs > 0 && racing && (r.bits & B.r1)) slideUntil = t + self.slideMs
      return true
    },
    release() {
      for (const id in fingers) delete fingers[id]
      landed = 0
      landedGo = false
      slideUntil = 0
      boostPending = false
      boostUntil = 0
      slideLock = 'idle'
      stickMemo = null
      eSlide = null
      r1Until = 0
      circleUntil = 0
      boostWait = 0
      autoAt = 0
      turnLock = null
      airborne = false
      startArmed = false
      hold.reset()
      cross = false
    },
    /**
     * What the fingers press now : { bits (active high), go (GO's Cross), gas (the brake stick
     * pushed up : GO), stick: [x, y] in -1..1 or
     * null, at: the stick's { ox, oy, x, y } in px (where it landed, where it is), ids: the controls
     * pressed (for drawing) }
     */
    read(only = null) {
      let bits = 0
      let go = false
      let gas = false // the brake stick pushed up (see `gas` below)
      let stick = null
      let lin = null
      let at = null
      const ids = []
      for (const id in fingers) {
        if (only !== null && id !== String(only)) continue
        const f = fingers[id]
        const s = f.start
        const under = hit(controls, f.x, f.y)
        if (s.type === 'stick') {
          // the steering's sensitivity (the user : « le contrôle de la direction est lent ») : full
          // lock at a share of the zone's reach, and a curve that turns harder from small moves
          const reach = s.reach * self.steer.reach
          const dx = (f.x - f.ox) / reach
          const dy = (f.y - f.oy) / reach
          const len = Math.hypot(dx, dy)
          const k = len > 1 ? 1 / len : 1
          // in a slide the curve is off : the slide's angle is the stick's whole range (into the turn
          // tight, away wide — the user : « on peut déraper plus ou moins loin ? »)
          const curve = sliding ? 1 : self.steer.curve
          const curved = len > 0 ? Math.min(1, len) ** curve / Math.min(1, len) : 0
          stick = [dx * k * curved, dy * k * curved]
          f.raw = [dx * k, dy * k]
          // the proportional stick, outside a slide : what the game is sent for this travel (the
          // page's own thresholds stay on `stick`)
          if (self.steer.linear && !sliding && len > 0) {
            const g = linearStick(Math.min(1, len)) / Math.min(1, len)
            lin = [dx * k * g, dy * k * g]
          }
          at = { ox: f.ox, oy: f.oy, x: f.ox + dx * k * reach, y: f.oy + dy * k * reach }
          if (f.drift) {
            bits |= B.r1
            ids.push('steer-slide')
          }
          if (s.brake) {
            const down = dy * k
            const side = Math.abs(dx * k)
            if (sliding || eSlide) f.braking = false
            else if (f.braking) f.braking = down >= 0.6 && side <= down
            else {
              const cone = down >= 0.9 && side <= down * BRAKE_CONE
              if (cone && f.flick === undefined) f.flick = clock - f.t0 <= BRAKE_FLICK_MS
              f.braking = cone && f.flick === true
            }
            if (f.braking) {
              bits |= B.square
              ids.push('brake')
            }
            // its mirror (the user, 2026-11-19 : « si on met le stick vers le haut faut que ça
            // avance ») : pushed straight up = GO, through the held accelerator ; the brake first
            const up = -dy * k
            if (sliding || eSlide || f.braking) f.gas = false
            else if (f.gas) f.gas = up >= 0.6 && side <= up
            else f.gas = up >= 0.8 && side <= up * 0.7
            if (f.gas) {
              gas = true
              ids.push('gas')
            }
          }
          continue
        }
        let b = 0
        let fromGo = false
        if (s.gesture) {
          if (f.mode === 'go') { go = true; ids.push(s.id) }
          continue
        }
        if (s.group) {
          if (under && under.group === s.group) f.last = under
          b = f.last.bits
          fromGo = !!f.last.go
          ids.push(f.last.id)
        } else if (s.anchor) {
          b = (f.noR1 ? s.bits & ~B.r1 : s.bits) | (under && under.boost ? under.bits : 0)
          ids.push(s.id)
          if (under && under.boost) ids.push(under.id)
        } else {
          const c = under ?? null
          if (c?.type === 'dpad') b = dpadBits(c, f.x, f.y)
          else if (c && c.type !== 'stick') b = c.bits
          fromGo = !!c?.go
          if (b && c) ids.push(c.id)
        }
        if (fromGo) {
          go = true
          b &= ~B.cross
        }
        bits |= b
      }
      return { bits, go, gas, stick, lin, at, ids }
    },
    /**
     * The pad now, as an 8-byte PSX packet at dst[at] (status, id, buttons lo / hi, right x y, left
     * x y) ; `race` : a race is driven (the game's word). Returns 0 while hidden.
     */
    packet(dst, at, race, now, slide = false, red = false, revving = false, made = 0, item = false, lights = 0, air = false) {
      hasItem = !!item
      airborne = !!air
      clock = now
      if (race !== racing) {
        racing = race
        self.onRacing?.(race)
      }
      sliding = !!slide
      // the boost's moment, as the game's red exhaust shows it : the boost controls light up
      if (!!red !== boostWindow) {
        boostWindow = !!red
        self.onWindow?.(boostWindow)
      }
      // the slide's boosts made (the game's count, 0 outside a slide) : « 1 · 2 · 3 »
      const n = sliding ? made : 0
      if (n !== boosts) {
        boosts = n
        self.onBoosts?.(n)
      }
      if (pulseUntil === -1) pulseUntil = now + 100
      if (pulseUntil && now >= pulseUntil) pulseUntil = pulse = 0
      const analog = self.analog || kind === 'a' || kind === 'b' || kind === 'd' || kind === 'e' || (kind === 'mine' && hasStick)
      if (!shown) {
        // hidden, the slot is left alone — but for the page's own tap
        if (!pulse) return 0
        const tapped = ~pulse & 0xffff
        dst[at] = 0
        dst[at + 1] = analog ? PAD_ANALOG : PAD_DIGITAL
        dst[at + 2] = tapped & 0xff
        dst[at + 3] = tapped >> 8
        dst[at + 4] = dst[at + 5] = dst[at + 6] = dst[at + 7] = 0x80
        return 1
      }
      const r = self.read()
      let bits = r.bits | landed | pulse
      // the stick pushed up is GO until the hold has locked : locked, it neither adds nor takes
      // anything (a short push would otherwise be the « tap on a locked GO » that lets it go)
      let go = r.go || landedGo || (r.gas && !goLatched())
      // the start (the user, 2026-12-01 : « press when the last light comes on ») : a press in the
      // countdown's last light is held back, then sent START_AT_MS before GO, kept until GO even if
      // the finger has left ; a press before that light is the player's own (the revs pumped, or
      // the engine choked) ; `lights` the countdown left (the game's units, ~1 ms ; 0 : none)
      const pressed = go && !wasGo
      wasGo = go
      if (kind === 'minimal' || !revving || !(lights > 0)) startArmed = false
      else {
        if (pressed && lights > START_AT_MS && lights <= 1000) startArmed = true
        if (startArmed) go = lights <= START_AT_MS
      }
      let stick = r.stick
      lastStick = stick
      // E : a finger still 200 ms on the right half, neither moved nor lifted : the hop / the slide
      for (const id in fingers) {
        const f = fingers[id]
        if (f.start.gesture && f.mode === 'pending' && !f.moved && now - f.t0 >= 200) { f.mode = 'done'; if (!f.hopped) hopOrSlide(now) }
        // softEnd : a touch kept on the right half in a slide lets the slide go (and taps no boost)
        if (self.softEnd && f.start.gesture && (f.mode === 'slide' || f.mode === 'slideWait') && !f.moved && !f.ended && eSlide && sliding && now - f.t0 >= SLIDE_END_MS) { f.ended = true; eSlide = null }
      }
      // softEnd : the third boost made (the game has counted it), the slide has nothing left to give —
      // let go on that very pull : each pull more is the kart turning further into the corner
      if (self.softEnd && eSlide && sliding && made >= 3) eSlide = null
      // between a steering thumb's lift and its re-touch, the stick stays where it was
      if (stickMemo && now > stickMemo.until) stickMemo = null
      if (!stick && stickMemo) stick = stickMemo.out
      landed = 0
      landedGo = false
      const brake = (bits & B.square) !== 0
      // the slide kept through a lift, its boost tapped (see slideUntil)
      if (brake || !racing) slideUntil = 0
      // the held slide : R down (a finger on an anchor, R1 its own) long enough in a slide → held
      let rDown = false
      for (const id in fingers) if (fingers[id].start.anchor && !fingers[id].noR1) rDown = true
      if (brake || !racing || (slideLock === 'held' && !sliding) || !(self.slideHoldMs > 0)) slideLock = 'idle'
      else if (slideLock === 'idle' && rDown && sliding) { slideLock = 'pressing'; slideSince = now }
      else if (slideLock === 'pressing' && (!rDown || !sliding)) slideLock = 'idle'
      else if (slideLock === 'pressing' && now - slideSince >= self.slideHoldMs) slideLock = 'held'
      if (slideLock === 'held') { bits |= B.r1; slideUntil = 0 }
      if (slideLock !== slideTold) {
        slideTold = slideLock
        self.onSlide?.(slideLock)
      }
      if (slideUntil && now > slideUntil) slideUntil = 0
      if (slideUntil) bits |= B.r1
      // E's slide : R1 while the game slides ; ended by the game, the steering thumb lifted, the
      // brake (the slide starts when the hop lands : 16 to 22 of the game's input reads after the tap as
      // measured in a race, 42b — R1 waits 0.7 s for it, 0.4 s left that no margin)
      if (eSlide) {
        let steering = false
        for (const id in fingers) if (fingers[id].start.type === 'stick') steering = true
        if (sliding) eSlide.seen = true
        if (steering) eSlide.thumb = true
        eSlide.since ??= now
        const lifted = eSlide.dir ? eSlide.thumb && !steering : !steering
        const wait = self.landHold && airborne ? LAND_HOLD_MS : 700
        if ((bits & B.square) || !racing || lifted || (eSlide.seen && !sliding) || (!eSlide.seen && now - eSlide.since > wait)) eSlide = null
        else {
          bits |= B.r1
          // a swiped slide : turned that way until the game slides
          if (eSlide.dir && !eSlide.seen) stick = [eSlide.dir, 0]
        }
      }
      if (r1Until === -1) r1Until = now + 100
      if (r1Until && now < r1Until) bits |= B.r1
      else r1Until = 0
      // R1 pressed while turning (E : the slide the tap asked for) : the stick full that way until
      // the game slides, 0.7 s from the press at most (turnLock)
      const r1 = (bits & B.r1) !== 0
      if (r1 && !wasR1) r1Since = now
      wasR1 = r1
      if (kind === 'minimal' || !racing || !r1 || sliding || now - r1Since > 700) turnLock = null
      else if (!turnLock) {
        const dir = eSlide && !eSlide.seen && eSlide.turn ? eSlide.turn
          : stick && stick[0] !== 0 && Math.hypot(stick[0], stick[1]) >= 0.35 ? Math.sign(stick[0]) : 0
        if (dir) turnLock = { dir }
      }
      // (a late lock is a hop's : it ends once a hop would have landed — a ramp's flight is longer,
      // and the kart would turn in the air all the way down)
      const locked = turnLock && now - r1Since >= self.lockLateMs && (!self.lockLateMs || now - r1Since <= LOCK_END_MS)
      if (locked) stick = [turnLock.dir, stick ? stick[1] : 0]
      // the proportional stick : the thumb's own stick only (a lock, a swiped slide are the page's)
      const out = stick && stick === r.stick && r.lin ? r.lin : stick
      if (circleUntil === -1) circleUntil = now + 100
      if (circleUntil && now < circleUntil) bits |= B.circle | itemDir
      else circleUntil = itemDir = 0
      // the auto boost : the page taps the slide's first boost AUTO_BOOST_MS into the red — unless
      // the player has tapped it
      if (red && !wasRed) autoAt = self.autoBoost && sliding && boosts === 0 ? now + AUTO_BOOST_MS : 0
      if (!red || boostPending || boostUntil) autoAt = 0
      else if (autoAt && now >= autoAt) { autoAt = 0; boostPending = true }
      wasRed = !!red
      if (boostPending) {
        // tapped in a slide before the red : kept `bufferMs` for the red to start
        if (self.bufferMs > 0 && sliding && !red && now < (boostWait ||= now + self.bufferMs)) {
          // waits
        } else {
          boostPending = false
          boostWait = 0
          boostUntil = now + 100
        }
      }
      if (boostUntil && now < boostUntil) bits |= B.l1
      else boostUntil = 0
      // put back after a fall, or the countdown : a timed press boosts there — GO plain, the hold off
      // (the user : « le auto accelerate se désactive quand on doit redémarrer après une chute »)
      // the brake lifts Cross while it brakes, the held GO kept : let go, the kart goes again (the
      // user, 2026-12-01 — a brake the thumb made by mistake no longer stopped the race's GO)
      cross = hold.update(now, { go, racing: racing && !revving }) && !brake
      if (hold.state !== held) {
        // why, for the measuring report (the user, 2026-11-19 : the hold let go after a hit, not
        // reproduced by a hit alone) : the last 20 changes
        const why = brake ? 'brake' : !racing ? 'race' : revving ? 'revving' : go ? 'go' : 'lift'
        holdLog.push({ t: Math.round(now), from: held, to: hold.state, why })
        if (holdLog.length > 20) holdLog.shift()
        held = hold.state
        self.onHold?.(held)
      }
      const buttons = ~(bits | (cross ? B.cross : 0)) & 0xffff
      if (racing && !revving) {
        did.start = true
        if (stick ? Math.abs(stick[0]) >= 0.5 : (bits & (B.left | B.right))) did.steer = true
        if (cross && didAt) did.goMs += Math.min(100, now - didAt)
        if (sliding) did.slide = true
        if (bits & B.circle) did.item = true
        if (bits & B.square) did.brake = true
        if (bits & B.r2) did.look = true
      }
      didAt = now
      dst[at] = 0
      dst[at + 1] = analog ? PAD_ANALOG : PAD_DIGITAL
      dst[at + 2] = buttons & 0xff
      dst[at + 3] = buttons >> 8
      dst[at + 4] = 0x80
      dst[at + 5] = 0x80
      dst[at + 6] = out ? byte(out[0]) : 0x80
      dst[at + 7] = out ? byte(out[1]) : 0x80
      return 1
    },
    /** The page taps these buttons itself, 100 ms from the next pull — shown or not (Start : the pause). */
    tap(bits) {
      pulse = bits
      pulseUntil = -1
    },
    /** A tap the game has not been given yet is dropped ; true when there was one. */
    untap() {
      if (pulseUntil !== -1) return false
      pulse = pulseUntil = 0
      return true
    },
    /** the viewport and its safe areas, as last placed */
    get view() { return view },
    /** the packet says analog whatever the layout (TouchPad.svelte : the enhanced A / B mode) */
    analog: false,
    /** how long R1 outlives a lift in a race (the slide kept, a re-touch = a boost) ; 0 = off */
    slideMs: 0,
    /** how far down (CSS px) a thumb on R rocks to boost ; 0 = off */
    rockPx: 0,
    /** how long R is kept down in a slide before the slide holds itself ; 0 = off */
    slideHoldMs: 0,
    /** the page taps the slide's boost itself at the meter's red (E's « turbo auto ») */
    autoBoost: false,
    /** how long a boost tapped before the red waits for it ; 0 = off */
    bufferMs: 0,
    /** E : a swipe left / right on the right half slides that way ; a tap uses the item held */
    swipeSlide: false,
    /** E : the slide's full stick comes this long after its tap (ms) ; 0 = with the tap */
    lockLateMs: 0,
    /** E : a slide asked in the air waits for the landing */
    landHold: false,
    /** E : the slide let go by the third boost, or by a touch kept on the right half */
    softEnd: false,
    /** E : the hop starts when the thumb lands, not when it lifts */
    hopDown: false,
    /** the stick's centre follows a thumb gone past the reach */
    follow: false,
    /** the slide's boosts made, as the game counts them (0 outside a slide) */
    get boosts() { return boosts },
    /** called with that count when it changes */
    onBoosts: null,
    /** where the last finger landed on a boost control, in px (TouchPad.svelte draws « 1 · 2 · 3 » there) */
    get boostAt() { return boostAt },
    /** E's slide kept by the page right now */
    get eSliding() { return !!eSlide },
    /** how long a steering thumb's lift waits for a re-touch that starts the slide ; 0 = off */
    retapMs: 0,
    /** the stick's sensitivity : full lock at `reach` × the zone's reach, |v| ** `curve` ; `linear` :
     * the game is sent the stick that turns the kart in proportion to the thumb's travel */
    steer: { reach: 1, curve: 1 },
    /** the held slide's state : idle · pressing · held */
    get slideLock() { return slideLock },
    /** called with the held slide's state when it changes (TouchPad.svelte) */
    onSlide: null,
    /** called when the slide's boost moment (the turbo meter's red) starts or ends */
    onWindow: null,
    /** R1 kept by a lift right now (TouchPad.svelte draws it) */
    get sliding() { return slideUntil > 0 },
    /** called with the new value when the game's « racing » changes (TouchPad.svelte) */
    onRacing: null,
    /** what the player has done since resetDid() : { start, steer, goMs, slide, item, brake, look } */
    get did() { return did },
    resetDid() {
      did.start = did.steer = did.slide = did.item = did.brake = did.look = false
      did.goMs = 0
    },
    /** the hold's last 20 changes, { t, from, to, why : brake · race · revving · go · lift } */
    get holdLog() { return holdLog },
    /** called with the hold's state when it changes (hold.js : idle, pressing, held, retouched) */
    onHold: null,
  }
  return self
}
