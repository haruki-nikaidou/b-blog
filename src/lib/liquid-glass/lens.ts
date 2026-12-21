/**
 * The tab bar's selection as a pure state machine: events in, one frame of shapes out. The
 * selected tab sits on a pill; a press lifts it into a magnifying lens that can be dragged
 * between tabs and settles on the nearest one. A pointer hovering over another tab shows a faint
 * pill there. Ported from @moerat/liquid-glass (motion/lens, segmented profile).
 */

import {
  clamp,
  createDeform,
  createLift,
  createPull,
  deformMoving,
  LENS_HOVER,
  liftMoving,
  liftPress,
  liftRelease,
  pullMoving,
  pullRelease,
  pullToward,
  SEGMENTED as config,
  SEGMENTED_DEFORM,
  stepDeform,
  stepLift,
  stepPull,
  STRETCH,
  TUNED_HZ,
  type Rect,
} from "./motion";
import {
  createSpring,
  springSet as set,
  springTo,
  stepSpring,
  type SpringParams,
} from "./spring";

export interface LensLayout {
  /** The bar in its own px, usually (0, 0, width, height). */
  readonly bar: Rect;
  /** Each tab's resting pill in bar px, in order along the bar. */
  readonly segments: readonly Rect[];
}

export interface LensFrame {
  readonly pill: Rect;
  readonly pillAlpha: number;
  readonly lens: Rect;
  readonly lensAlpha: number;
  /** 0..1: how lifted the lens is (drives magnification, rim and shadow). */
  readonly lift: number;
  readonly magnify: number;
  readonly hoverPill: Rect | null;
  readonly hoverAlpha: number;
  readonly selected: number;
  readonly moving: boolean;
}

type Touch =
  | { readonly phase: "idle" }
  | { readonly phase: "pressed"; readonly index: number }
  | { readonly phase: "dragging"; readonly index: number }
  | { readonly phase: "settling" };

/** The selection, or -1 while no tab is current (a page outside the bar). */
export class LensMachine {
  private layout: LensLayout;
  private selectedIndex: number;
  private touch: Touch = { phase: "idle" };
  private finger = { originX: 0, drag: 0, pointerY: null as number | null };
  private readonly x;
  private readonly lift = createLift();
  private readonly pull = createPull();
  private readonly deform = createDeform();
  private readonly hover;
  private hoverIndex: number | null = null;
  private pressedAt = 0;
  private liftHoldUntil: number | null = null;

  constructor(
    layout: LensLayout,
    selected: number,
    private readonly reduced: () => boolean,
  ) {
    this.layout = layout;
    this.selectedIndex = selected;
    this.x = createSpring(this.centre(Math.max(selected, 0)));
    this.hover = { alpha: createSpring(0), x: createSpring(this.centre(Math.max(selected, 0))) };
  }

  get selected(): number {
    return this.selectedIndex;
  }

  get dragging(): boolean {
    return this.touch.phase === "dragging";
  }

  private get touching(): boolean {
    return this.touch.phase === "pressed" || this.touch.phase === "dragging";
  }

  private centre(index: number): number {
    const segs = this.layout.segments;
    const seg = segs[clamp(index, 0, Math.max(0, segs.length - 1))];
    return seg ? seg.x + seg.width / 2 : this.layout.bar.x + this.layout.bar.width / 2;
  }

  private travel(target: number, spring: SpringParams): void {
    if (this.reduced()) set(this.x, target);
    else springTo(this.x, target, spring);
  }

  /** The resting pill size and vertical centre at `x`, interpolated between tabs. */
  private faceAt(x: number): { width: number; height: number; y: number } {
    const segs = this.layout.segments;
    const at = (s: Rect) => ({
      c: s.x + s.width / 2,
      width: s.width,
      height: s.height,
      y: s.y + s.height / 2,
    });
    const firstSeg = segs[0];
    if (!firstSeg) {
      const bar = this.layout.bar;
      return { width: bar.height, height: bar.height, y: bar.y + bar.height / 2 };
    }
    let lower = at(firstSeg);
    if (x <= lower.c || segs.length === 1) return lower;
    for (let i = 1; i < segs.length; i += 1) {
      const upper = at(segs[i]!);
      if (x <= upper.c) {
        const t = upper.c > lower.c ? (x - lower.c) / (upper.c - lower.c) : 0;
        return {
          width: lower.width + (upper.width - lower.width) * t,
          height: lower.height + (upper.height - lower.height) * t,
          y: lower.y + (upper.y - lower.y) * t,
        };
      }
      lower = upper;
    }
    return lower;
  }

  private nearest(x: number): number {
    let best = this.selectedIndex;
    let distance = Infinity;
    for (let i = 0; i < this.layout.segments.length; i += 1) {
      const d = Math.abs(this.centre(i) - x);
      if (d < distance) {
        distance = d;
        best = i;
      }
    }
    return best;
  }

  private releaseLift(): void {
    this.liftHoldUntil = null;
    liftRelease(this.lift, config.lift);
  }

  private settle(index: number, spring: SpringParams): void {
    if (this.touch.phase === "idle") this.touch = { phase: "settling" };
    this.selectedIndex = index;
    this.travel(this.centre(index), spring);
  }

  /** The bar stays anchored; only the lens yields beyond an end. */
  private pullBar(): void {
    if (this.reduced()) return;
    const { finger, layout } = this;
    const point = {
      x: finger.originX + finger.drag,
      y: finger.pointerY ?? layout.bar.y + layout.bar.height / 2,
    };
    pullToward(this.pull, point, layout.bar, config.follow, STRETCH.segmentLimit, 0);
  }

  setLayout(next: LensLayout): void {
    this.layout = next;
    this.selectedIndex = clamp(this.selectedIndex, -1, next.segments.length - 1);
    const home = this.centre(Math.max(this.selectedIndex, 0));
    // A resize must not animate the lens across the bar.
    if (!this.touching && !this.x.active) set(this.x, home);
    else if (!this.touching) springTo(this.x, home, this.x.params ?? config.tap);
  }

  /** Jump to `index` at rest: the selection changed from outside (a page restored from cache). */
  select(index: number): void {
    this.touch = { phase: "idle" };
    this.selectedIndex = index;
    this.liftHoldUntil = null;
    this.lift.phase = "resting";
    set(this.lift.value, 0);
    set(this.x, this.centre(Math.max(index, 0)));
  }

  setHover(index: number | null): void {
    this.hoverIndex = index;
  }

  /** A pointer went down on tab `index` at `point` (bar px); `now` in ms. */
  press(index: number, point: { x: number; y: number }, now: number): void {
    // Without a selection the lens appears under the finger instead of gliding in.
    if (this.selectedIndex < 0) set(this.x, this.centre(index));
    this.touch = { phase: "pressed", index };
    this.pressedAt = now;
    this.liftHoldUntil = null;
    this.finger = { originX: point.x, drag: 0, pointerY: null };
    const target = this.centre(index);
    if (this.x.target !== target) this.travel(target, config.tap);
    if (this.reduced()) return;
    set(this.hover.alpha, 0);
    liftPress(this.lift, config.lift);
  }

  move(point: { x: number; y: number }): void {
    const touch = this.touch;
    if (touch.phase !== "pressed" && touch.phase !== "dragging") return;
    this.finger.pointerY = point.y;
    const displacement = point.x - this.finger.originX;
    if (touch.phase === "pressed" && Math.abs(displacement) < config.followSlopPx) {
      this.pullBar();
      return;
    }
    this.touch = { phase: "dragging", index: touch.index };
    this.finger.drag = displacement;
    const last = this.layout.segments.length - 1;
    this.travel(
      clamp(this.centre(touch.index) + displacement, this.centre(0), this.centre(last)),
      config.follow,
    );
    this.pullBar();
  }

  /**
   * The finger lifted. With `commit` the lens settles on the nearest tab after a drag, or on the
   * pressed one after a tap; without, it returns to the selection. Returns the selected tab.
   */
  release(commit: boolean, now: number): number {
    const touch = this.touch;
    const dragging = touch.phase === "dragging";
    const pressed = touch.phase === "pressed" || touch.phase === "dragging" ? touch.index : null;
    const before = this.selectedIndex;
    this.touch = { phase: "settling" };
    if (!this.reduced()) pullRelease(this.pull, config.follow);
    if (commit && pressed !== null && dragging)
      this.settle(this.nearest(this.centre(pressed) + this.finger.drag), config.snap);
    else if (commit && pressed !== null) this.settle(pressed, config.tap);
    else this.travel(this.centre(Math.max(this.selectedIndex, 0)), config.tap);
    // A quick tap that moved the selection stays glass while the lens glides there.
    const holdUntil =
      this.selectedIndex !== before && !this.reduced() ? this.pressedAt + config.minLiftMs : 0;
    if (now < holdUntil) this.liftHoldUntil = holdUntil;
    else if (this.lift.phase !== "resting") this.releaseLift();
    return this.selectedIndex;
  }

  private hovered(): number | null {
    const index = this.hoverIndex;
    if (
      index === null ||
      this.touching ||
      this.lift.value.value > 0.001 ||
      index === this.selectedIndex ||
      index < 0 ||
      index >= this.layout.segments.length
    )
      return null;
    return index;
  }

  private stepHover(dt: number): void {
    const { alpha, x } = this.hover;
    const index = this.hovered();
    if (index !== null) {
      const target = this.centre(index);
      // A pill fading in appears in place; a shown one slides to the next tab.
      if (this.reduced() || alpha.value <= 0.001) set(x, target);
      else if (x.target !== target) springTo(x, target, LENS_HOVER.slide);
    }
    const shown = index === null ? 0 : 1;
    if (this.reduced()) set(alpha, shown);
    else if (alpha.target !== shown) springTo(alpha, shown, LENS_HOVER.fade);
    stepSpring(alpha, dt);
    stepSpring(x, dt);
  }

  /** Advance by `dt` seconds; `now` in ms. */
  advance(dt: number, now: number): LensFrame {
    if (this.reduced()) {
      this.liftHoldUntil = null;
      this.lift.phase = "resting";
      set(this.lift.value, 0);
      set(this.x, this.x.target);
      set(this.pull.x, 0);
      set(this.pull.y, 0);
      this.deform.stretch = this.deform.rate = this.deform.pace = 0;
    }
    if (this.liftHoldUntil !== null && now >= this.liftHoldUntil) this.releaseLift();
    stepLift(this.lift, dt, config.lift);
    // Resolve travel and deformation together at up to 1/120 s per step, so a missed frame
    // can't turn a braking impulse into a large jump in shape.
    for (let left = Math.min(dt, 0.1); left > 0; left -= 1 / TUNED_HZ) {
      const h = Math.min(left, 1 / TUNED_HZ);
      stepSpring(this.x, h);
      const speed = this.lift.value.value > 0 ? this.x.velocity : 0;
      stepDeform(this.deform, speed, SEGMENTED_DEFORM, h);
    }
    const lift = clamp(this.lift.value.value, 0, 1);
    if (this.touch.phase === "settling" && !this.x.active) this.touch = { phase: "idle" };
    this.stepHover(dt);
    stepPull(this.pull, dt);

    const stretchAlong = this.deform.stretch * lift;
    const x = this.x.value;
    const face = this.faceAt(x);
    const width = face.width + 2 * config.outsetAlong * face.height * lift;
    const height = face.height * (1 + 2 * config.outsetAcross * lift);
    const lensAlpha = clamp(lift / 0.32, 0, 1);
    // Without a selection there is no pill to rest on: only the lifted lens shows.
    const pillAlpha = this.selectedIndex < 0 && !this.touching ? 0 : clamp(1 - lift / 0.55, 0, 1);
    const edge = this.pull.x.value;
    const lensWidth = width * (1 + stretchAlong) + Math.abs(edge);
    const lensHeight = height * (1 - config.squashAcross * stretchAlong);
    const selection: Rect = {
      x: x + edge / 2 - lensWidth / 2,
      y: face.y - lensHeight / 2,
      width: lensWidth,
      height: lensHeight,
    };
    const hoverX = this.hover.x.value;
    const hoverFace = this.faceAt(hoverX);
    const hoverAlpha = clamp(this.hover.alpha.value, 0, 1);

    return {
      pill: selection,
      pillAlpha,
      lens: selection,
      lensAlpha,
      lift,
      magnify: 1 + (config.magnify - 1) * lift,
      hoverPill:
        hoverAlpha > 0.001
          ? {
              x: hoverX - hoverFace.width / 2,
              y: hoverFace.y - hoverFace.height / 2,
              width: hoverFace.width,
              height: hoverFace.height,
            }
          : null,
      hoverAlpha: hoverAlpha * LENS_HOVER.ink,
      selected: this.selectedIndex,
      moving:
        pullMoving(this.pull) ||
        liftMoving(this.lift) ||
        this.x.active ||
        deformMoving(this.deform) ||
        this.liftHoldUntil !== null ||
        this.hover.alpha.active ||
        this.hover.x.active,
    };
  }
}

/** How far the lens can reach past the bar's border box, CSS px, including its shadow ring. */
export function lensReach(layout: LensLayout): number {
  const pill = Math.max(0, ...layout.segments.map((s) => s.height));
  const bar = layout.bar;
  const lens = pill * (1 + 2 * config.outsetAcross);
  const tallest = lens * (1 - config.squashAcross * SEGMENTED_DEFORM.narrowest);
  let past = 0;
  for (const seg of [layout.segments[0], layout.segments[layout.segments.length - 1]]) {
    if (!seg) continue;
    const half = ((seg.width + 2 * config.outsetAlong * seg.height) * (1 + SEGMENTED_DEFORM.widest)) / 2;
    const centre = seg.x + seg.width / 2;
    past = Math.max(past, half - Math.min(centre - bar.x, bar.x + bar.width - centre));
  }
  past += STRETCH.segmentLimit;
  const overhang = Math.max(0, (tallest - bar.height) / 2, past) + 3;
  const fit = clamp(lens / 2 / 42, 0.25, 1.5);
  return Math.ceil(overhang + 2.5 * 9 * fit + 10 * fit);
}
