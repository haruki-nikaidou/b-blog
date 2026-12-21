/**
 * Damped springs, described by a damping ratio (1 is critically damped, below 1 bounces) and a
 * response: the period in seconds of the undamped oscillation (ω = 2π / response). Stepping uses
 * the closed-form solution, so a long or uneven frame lands exactly where the spring would be.
 *
 * Retargeting keeps the current value and velocity, so any motion can be interrupted and reversed
 * mid-flight without a jump.
 */

export interface SpringParams {
  readonly dampingRatio: number;
  /** Seconds. */
  readonly response: number;
  /** Stop at the target instead of overshooting it. */
  readonly clamp?: boolean;
}

export interface Spring {
  value: number;
  velocity: number;
  target: number;
  params: SpringParams | null;
  /** False once the spring has come to rest on its target. */
  active: boolean;
}

const REST_DISPLACEMENT = 1e-4;
const REST_SPEED = 1e-3;

export const createSpring = (value = 0): Spring => ({
  value,
  velocity: 0,
  target: value,
  params: null,
  active: false,
});

export const clamped = (params: SpringParams): SpringParams => ({ ...params, clamp: true });

/** Send a spring towards `target`, keeping its value and velocity. */
export function springTo(spring: Spring, target: number, params: SpringParams): void {
  spring.target = target;
  spring.params = params;
  spring.active = true;
}

/** Put a spring at `value` and stop it. */
export function springSet(spring: Spring, value: number): void {
  spring.value = value;
  spring.target = value;
  spring.velocity = 0;
  spring.active = false;
}

/** Offset from target and velocity after `t` seconds, for a spring starting at (x0, v0). */
function solveSpring(
  params: SpringParams,
  x0: number,
  v0: number,
  t: number,
): { offset: number; velocity: number } {
  const omega = (2 * Math.PI) / params.response;
  const zeta = params.dampingRatio;
  if (zeta < 1) {
    const wd = omega * Math.sqrt(1 - zeta * zeta);
    const decay = Math.exp(-zeta * omega * t);
    const b = (v0 + zeta * omega * x0) / wd;
    const cos = Math.cos(wd * t);
    const sin = Math.sin(wd * t);
    return {
      offset: decay * (x0 * cos + b * sin),
      velocity: decay * ((b * wd - zeta * omega * x0) * cos - (x0 * wd + zeta * omega * b) * sin),
    };
  }
  if (zeta === 1) {
    const b = v0 + omega * x0;
    const decay = Math.exp(-omega * t);
    return { offset: (x0 + b * t) * decay, velocity: (b - omega * (x0 + b * t)) * decay };
  }
  const root = omega * Math.sqrt(zeta * zeta - 1);
  const r1 = -zeta * omega + root;
  const r2 = -zeta * omega - root;
  const c2 = (v0 - r1 * x0) / (r2 - r1);
  const c1 = x0 - c2;
  const e1 = Math.exp(r1 * t);
  const e2 = Math.exp(r2 * t);
  return { offset: c1 * e1 + c2 * e2, velocity: c1 * r1 * e1 + c2 * r2 * e2 };
}

/** Advance a spring by `dt` seconds. Returns whether it is still moving. */
export function stepSpring(spring: Spring, dt: number): boolean {
  if (!spring.active || !spring.params || !(dt > 0)) return spring.active;
  const x0 = spring.value - spring.target;
  const { offset, velocity } = solveSpring(spring.params, x0, spring.velocity, dt);
  // A clamped spring stops the moment it reaches or crosses its target.
  const crossed =
    spring.params.clamp === true &&
    (offset === 0 || (x0 !== 0 && Math.sign(offset) !== Math.sign(x0)));
  const resting = Math.abs(offset) < REST_DISPLACEMENT && Math.abs(velocity) < REST_SPEED;
  if (crossed || resting) {
    spring.value = spring.target;
    spring.velocity = 0;
    spring.active = false;
  } else {
    spring.value = spring.target + offset;
    spring.velocity = velocity;
  }
  return spring.active;
}

/**
 * One semi-implicit Euler step of a spring towards `target`, for values pushed around every frame
 * (press light, deformation) rather than released towards a rest point.
 */
export function stepRate(
  value: number,
  rate: number,
  target: number,
  params: SpringParams,
  dt: number,
): { value: number; rate: number } {
  const omega = (2 * Math.PI) / params.response;
  const next = rate + (omega * omega * (target - value) - 2 * params.dampingRatio * omega * rate) * dt;
  return { value: value + next * dt, rate: next };
}
