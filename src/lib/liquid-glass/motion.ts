/**
 * The small motion machines every pressed piece of glass uses: a lift that rises while pressed, a
 * light that gathers under the finger, a rubber-band pull past the edge, and the deformation of a
 * lens moving at speed. Ported from @moerat/liquid-glass (motion/lift, stretch, press, deform).
 */

import {
  clamped,
  createSpring,
  springSet,
  springTo,
  stepRate,
  stepSpring,
  type Spring,
  type SpringParams,
} from "./spring";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Corner radii, clockwise from the top left. */
export type Radii = [number, number, number, number];

export const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

/** Corners no larger than half the shorter side, so every shape stays drawable. */
export function fitRadii(radii: Radii, rect: Rect): Radii {
  const half = Math.min(rect.width, rect.height) / 2;
  return radii.map((r) => clamp(r, 0, half)) as Radii;
}

export const scaleRadii = (radii: Radii, scale: number): Radii =>
  radii.map((r) => r * scale) as Radii;

/** The display rate the per-frame constants were tuned at. */
export const TUNED_HZ = 120;

// ---------------------------------------------------------------------------------------------
// Constants (dampingRatio, response seconds)
// ---------------------------------------------------------------------------------------------

export interface LiftSprings {
  readonly rise: SpringParams;
  readonly fall: SpringParams;
  /** Release during the rise: fall at once only if the lift already peaked. */
  readonly fallsIfPeakedOnRelease: boolean;
}

const PEAK_AT = 0.99;

const PRESS_LIGHT = {
  rise: { dampingRatio: 0.8, response: 0.18 },
  fall: { dampingRatio: 1, response: 0.44 },
  slice: 1 / TUNED_HZ,
  gone: 0.001,
  restValue: 5e-4,
  restRate: 0.005,
} as const;

export const STRETCH = {
  limit: 32,
  resistance: 0.12,
  /** How much a pull along one axis squeezes the other. */
  squeeze: 0.38,
  segmentLimit: 6,
} as const;

export const PRESS = {
  lift: {
    rise: { dampingRatio: 0.54, response: 0.18 },
    fall: { dampingRatio: 0.45, response: 0.3 },
    fallsIfPeakedOnRelease: true,
  } satisfies LiftSprings,
  scale: 1 + 16 / 90,
  measuredSize: 90,
  pullLimit: 32,
  drift: 1.1,
  minimumGrow: 5.5,
  follow: { dampingRatio: 0.82, response: 0.14 },
  settle: { dampingRatio: 0.62, response: 0.33 },
} as const;

/** A segmented control: the bar stays put, the selection lifts into a magnifying lens. */
export const SEGMENTED = {
  lift: {
    rise: { dampingRatio: 0.82, response: 0.18 },
    fall: clamped({ dampingRatio: 0.9, response: 0.245 }),
    fallsIfPeakedOnRelease: true,
  } satisfies LiftSprings,
  tap: { dampingRatio: 0.84, response: 0.34 },
  snap: { dampingRatio: 0.86, response: 0.32 },
  follow: { dampingRatio: 0.82, response: 0.14 },
  outsetAlong: 0.4,
  outsetAcross: 0.34,
  followSlopPx: 3,
  magnify: 1.19,
  minLiftMs: 180,
  squashAcross: 2.4,
} as const;

export const LENS_HOVER = {
  fade: { dampingRatio: 1, response: 0.16 },
  slide: { dampingRatio: 0.9, response: 0.15 },
  /** The hover pill's opacity, as a share of the selected pill's. */
  ink: 0.48,
} as const;

export interface DeformParams {
  readonly spring: SpringParams;
  readonly fastAt: number;
  readonly fastest: number;
  readonly jolt: number;
  readonly narrowest: number;
  readonly widest: number;
}

export const SEGMENTED_DEFORM: DeformParams = {
  spring: { dampingRatio: 0.48, response: 0.26 },
  fastAt: 520,
  fastest: 0.09,
  jolt: 5.5,
  narrowest: -0.06,
  widest: 0.11,
};

// ---------------------------------------------------------------------------------------------
// Lift: rises to 1 while pressed; a quick tap still shows the whole rise before it falls.
// ---------------------------------------------------------------------------------------------

export type LiftPhase = "resting" | "rising" | "peaked" | "waiting" | "falling";

export interface Lift {
  phase: LiftPhase;
  readonly value: Spring;
}

export const createLift = (): Lift => ({ phase: "resting", value: createSpring(0) });

function fall(lift: Lift, springs: LiftSprings): void {
  lift.phase = "falling";
  springTo(lift.value, 0, springs.fall);
}

export function liftPress(lift: Lift, springs: LiftSprings): void {
  lift.phase = "rising";
  springTo(lift.value, 1, springs.rise);
}

export function liftRelease(lift: Lift, springs: LiftSprings): void {
  const rising = lift.phase === "rising" || lift.phase === "waiting";
  const peaked = springs.fallsIfPeakedOnRelease && lift.value.value >= PEAK_AT;
  if (rising && !peaked) lift.phase = "waiting";
  else fall(lift, springs);
}

export function stepLift(lift: Lift, dt: number, springs: LiftSprings): void {
  stepSpring(lift.value, dt);
  const atPeak = lift.value.value >= PEAK_AT;
  if (lift.phase === "rising" && atPeak) lift.phase = "peaked";
  else if (lift.phase === "waiting" && atPeak) fall(lift, springs);
  else if (lift.phase === "falling" && !lift.value.active) lift.phase = "resting";
}

export const liftMoving = (lift: Lift): boolean => lift.value.active || lift.phase === "waiting";

// ---------------------------------------------------------------------------------------------
// Press light: gathers under a finger, lingers briefly after a short tap, then fades.
// ---------------------------------------------------------------------------------------------

type LightPhase =
  | { readonly phase: "idle" }
  | { readonly phase: "rising" }
  | { readonly phase: "full" }
  | { readonly phase: "finishing" }
  | { readonly phase: "lingering"; readonly wait: number; readonly waitRate: number }
  | { readonly phase: "falling" };

export interface PressLight {
  state: LightPhase;
  value: number;
  rate: number;
}

export const createPressLight = (): PressLight => ({ state: { phase: "idle" }, value: 0, rate: 0 });

export const lightPressed = (light: PressLight): boolean =>
  light.state.phase === "rising" || light.state.phase === "full";

export function lightPress(light: PressLight): void {
  light.state = { phase: "rising" };
}

export function lightRelease(light: PressLight): void {
  if (light.state.phase === "rising") light.state = { phase: "finishing" };
  else if (light.state.phase === "full") light.state = { phase: "lingering", wait: 0, waitRate: 0 };
}

export function lightMoving(light: PressLight): boolean {
  switch (light.state.phase) {
    case "rising":
    case "full":
      return (
        Math.abs(light.value - 1) > PRESS_LIGHT.restValue ||
        Math.abs(light.rate) > PRESS_LIGHT.restRate
      );
    case "lingering":
      return true;
    case "idle":
    case "finishing":
    case "falling":
      return light.value > 0;
  }
}

/** Rise towards full; true once there. */
function rise(light: PressLight, dt: number): boolean {
  const next = stepRate(light.value, light.rate, 1, PRESS_LIGHT.rise, dt);
  light.value = next.value;
  light.rate = next.rate;
  return light.value >= 1;
}

function sliceLight(light: PressLight, dt: number): void {
  const { state } = light;
  switch (state.phase) {
    case "idle":
      return;
    case "rising":
      if (rise(light, dt)) light.state = { phase: "full" };
      return;
    case "full":
      rise(light, dt);
      return;
    case "finishing":
      if (light.value <= 0) {
        light.state = { phase: "idle" };
        return;
      }
      if (rise(light, dt)) light.state = { phase: "falling" };
      return;
    case "lingering": {
      rise(light, dt);
      const wait = stepRate(state.wait, state.waitRate, 1, PRESS_LIGHT.rise, dt);
      light.state =
        wait.value >= 1
          ? { phase: "falling" }
          : { phase: "lingering", wait: wait.value, waitRate: wait.rate };
      return;
    }
    case "falling": {
      const next = stepRate(light.value, light.rate, 0, PRESS_LIGHT.fall, dt);
      const gone = next.value <= PRESS_LIGHT.gone;
      light.value = gone ? 0 : next.value;
      light.rate = gone ? 0 : next.rate;
      if (gone) light.state = { phase: "idle" };
      return;
    }
  }
}

/** The light is an explicit integrator, stepped in fixed slices so it reads the same at any rate. */
export function stepLight(light: PressLight, dt: number): void {
  for (let left = dt; left > 0; left -= PRESS_LIGHT.slice)
    sliceLight(light, Math.min(PRESS_LIGHT.slice, left));
}

// ---------------------------------------------------------------------------------------------
// Pull: a rubber band towards a finger outside the glass.
// ---------------------------------------------------------------------------------------------

/** rubberBand(d) = (1 − 1 / (d · resistance / limit + 1)) · limit */
export function rubberBand(distance: number, limit: number, resistance: number): number {
  if (!(limit > 0) || distance === 0) return 0;
  const magnitude = Math.abs(distance);
  return Math.sign(distance) * (1 - 1 / ((magnitude * resistance) / limit + 1)) * limit;
}

function outside(value: number, start: number, size: number): number {
  if (value < start) return value - start;
  if (value > start + size) return value - start - size;
  return 0;
}

export interface Pull {
  readonly x: Spring;
  readonly y: Spring;
}

export const createPull = (): Pull => ({ x: createSpring(0), y: createSpring(0) });

/** Pull towards a point: rubber-banded outside `rect`, zero inside. */
export function pullToward(
  pull: Pull,
  point: { readonly x: number; readonly y: number },
  rect: Rect,
  params: SpringParams,
  limit: number,
  crossLimit = limit,
): void {
  const x = rubberBand(outside(point.x, rect.x, rect.width), limit, STRETCH.resistance);
  const y = rubberBand(outside(point.y, rect.y, rect.height), crossLimit, STRETCH.resistance);
  if (x !== pull.x.target || pull.x.active) springTo(pull.x, x, params);
  if (y !== pull.y.target || pull.y.active) springTo(pull.y, y, params);
}

export function pullRelease(pull: Pull, params: SpringParams): void {
  springTo(pull.x, 0, params);
  springTo(pull.y, 0, params);
}

// The pull is in CSS px: stop below visible displacement and speed.
function stepAxis(axis: Spring, dt: number): void {
  if (
    stepSpring(axis, dt) &&
    Math.abs(axis.value - axis.target) < 0.005 &&
    Math.abs(axis.velocity) < 0.1
  )
    springSet(axis, axis.target);
}

export function stepPull(pull: Pull, dt: number): void {
  stepAxis(pull.x, dt);
  stepAxis(pull.y, dt);
}

export const pullMoving = (pull: Pull): boolean => pull.x.active || pull.y.active;

/**
 * `rect` scaled by (sx, sy) about its centre, grown towards the pull and squeezed across it, as a
 * drop of liquid would.
 */
export function stretchedRect(rect: Rect, pull: Pull, sx: number, sy: number, drift: number): Rect {
  const px = pull.x.value;
  const py = pull.y.value;
  const squeezeX = 1 / (1 + (Math.abs(py) / Math.max(rect.height, 1e-6)) * STRETCH.squeeze);
  const squeezeY = 1 / (1 + (Math.abs(px) / Math.max(rect.width, 1e-6)) * STRETCH.squeeze);
  const width = (rect.width * sx + Math.abs(px)) * squeezeX;
  const height = (rect.height * sy + Math.abs(py)) * squeezeY;
  const cx = rect.x + rect.width / 2 + px * drift;
  const cy = rect.y + rect.height / 2 + py * drift;
  return { x: cx - width / 2, y: cy - height / 2, width, height };
}

// ---------------------------------------------------------------------------------------------
// Deformation: a lens stretches along its path with speed and wobbles back when it stops.
// ---------------------------------------------------------------------------------------------

export interface Deform {
  stretch: number;
  rate: number;
  pace: number;
}

export const createDeform = (): Deform => ({ stretch: 0, rate: 0, pace: 0 });

export const deformMoving = (state: Deform): boolean =>
  Math.abs(state.stretch) > 5e-4 || Math.abs(state.rate) > 0.005;

export function stepDeform(state: Deform, speed: number, params: DeformParams, dt: number): void {
  if (dt <= 0) return;
  const pace = Math.min(1, Math.abs(speed) / params.fastAt);
  const kick = params.jolt * Math.min(0, pace - state.pace);
  const next = stepRate(state.stretch, state.rate + kick, pace * params.fastest, params.spring, dt);
  state.stretch = clamp(next.value, params.narrowest, params.widest);
  state.rate = next.rate;
  state.pace = pace;
  if (pace === 0 && !deformMoving(state)) {
    state.rate = 0;
    state.stretch = 0;
  }
}

// ---------------------------------------------------------------------------------------------
// Press: a glass button grows, a light gathers in it, and a finger dragged outside pulls it.
// ---------------------------------------------------------------------------------------------

export interface PressFrame {
  readonly body: Rect;
  readonly scale: number;
  readonly light: number;
  readonly moving: boolean;
}

/** The full-press scale for a button `width` px wide: proportional, with a floor and a cap. */
export function pressScale(width: number): number {
  if (!(width > 0)) return 1;
  const grow = clamp(
    width * (PRESS.scale - 1),
    PRESS.minimumGrow,
    PRESS.measuredSize * (PRESS.scale - 1),
  );
  return 1 + grow / width;
}

/** How far a pressed button can reach past its border box, CSS px. */
export function pressReach(width: number, height: number): number {
  const grow = ((pressScale(width) - 1) * Math.max(width, height)) / 2;
  const pull = Math.min(PRESS.pullLimit, Math.max(width, height) * 0.45) * PRESS.drift;
  return Math.ceil(grow + pull);
}

export class PressMachine {
  private rest: Rect = { x: 0, y: 0, width: 0, height: 0 };
  private readonly grow = createLift();
  private readonly light = createPressLight();
  private readonly pull = createPull();

  constructor(private readonly reduced: () => boolean) {}

  get pressed(): boolean {
    return lightPressed(this.light);
  }

  size(width: number, height: number): void {
    this.rest = { x: 0, y: 0, width, height };
  }

  press(): void {
    lightPress(this.light);
    if (!this.reduced()) liftPress(this.grow, PRESS.lift);
  }

  /** Where the finger is now, in the button's px. */
  move(point: { x: number; y: number }): void {
    if (!this.pressed || this.reduced()) return;
    pullToward(
      this.pull,
      point,
      this.rest,
      PRESS.follow,
      Math.min(PRESS.pullLimit, this.rest.width * 0.45),
      Math.min(PRESS.pullLimit, this.rest.height * 0.45),
    );
  }

  release(): void {
    if (this.pressed) {
      liftRelease(this.grow, PRESS.lift);
      pullRelease(this.pull, PRESS.settle);
    }
    lightRelease(this.light);
  }

  advance(dt: number): PressFrame {
    stepLight(this.light, dt);
    if (this.reduced()) {
      springSet(this.pull.x, 0);
      springSet(this.pull.y, 0);
      springSet(this.grow.value, 0);
      this.grow.phase = "resting";
    } else {
      stepLift(this.grow, dt, PRESS.lift);
      stepPull(this.pull, dt);
    }
    const scale = 1 + (pressScale(this.rest.width) - 1) * this.grow.value.value;
    return {
      body: stretchedRect(this.rest, this.pull, scale, scale, PRESS.drift),
      scale,
      light: this.light.value,
      moving: lightMoving(this.light) || liftMoving(this.grow) || pullMoving(this.pull),
    };
  }
}
