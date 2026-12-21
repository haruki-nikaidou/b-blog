/**
 * Regular (frosted) glass, as @moerat/liquid-glass resolves it (core/material):
 *
 * - `frost` is the Gaussian sigma of the blurred backdrop, CSS px, averaged on cells in a gamma
 *   that favours the lighter (light glass, 1.4) or darker (dark glass, 0.8) detail.
 * - The rim bends what is behind it inward: a point `depth` px inside the edge looks
 *   `pull × radius × (1 − depth / bezel)^falloff` px further in.
 * - The face's tone on luma: `lift + luma × (gain − curve × luma)`, then saturation around it.
 * - Lighting: two thin specular rims from a light straight above, a sheen just inside the lit
 *   edges, a faint shade inside the top and flanks, and a hairline just outside the edge.
 */

import { clamp } from "./motion";

export type Appearance = "light" | "dark";

/** From 0 ("clear": more of the backdrop, sharper) to 1 ("tinted": frostier, a stronger face). */
export type TintAmount = number | "clear" | "default" | "tinted";

export interface Shadow {
  readonly y: number;
  /** Gaussian sigma, CSS px. */
  readonly sigma: number;
  readonly alpha: number;
}

export interface Material {
  readonly appearance: Appearance;
  readonly frost: number;
  readonly frostGamma: number;
  readonly bezel: number;
  readonly pull: number;
  readonly falloff: number;
  readonly lift: number;
  readonly gain: number;
  readonly curve: number;
  readonly saturation: number;
  readonly shine: number;
  readonly sheen: number;
  readonly hairline: number;
  readonly hairlineCap: number;
  readonly shadow: Shadow;
  /** Colored glass: straight RGBA, keeping some of the light and dark behind it; null for none. */
  readonly tint: readonly [number, number, number, number] | null;
}

export function tintAmountOf(amount: TintAmount | undefined): number {
  if (amount === "clear") return 0;
  if (amount === "tinted") return 1;
  if (amount === undefined || amount === "default" || !Number.isFinite(amount)) return 0.5;
  return clamp(amount, 0, 1);
}

const RIM = { bezel: 15, pull: 1 / 3, falloff: 2.5 } as const;

const LIGHTING = {
  light: { sheen: 0.099, hairlineCap: 0.3, shine: 0.198, hairline: 0.38 },
  dark: { sheen: 0.0825, hairlineCap: 0, shine: 0.275, hairline: 0.46 },
} as const;

/** The face at tint amount 0.5. */
const FACE = {
  light: { frost: 10, lift: 128 / 255, gain: 0.55, curve: 0.06, saturation: 1.08 },
  dark: { frost: 10, lift: 20 / 255, gain: 0.86, curve: 0.42, saturation: 1.28 },
} as const;

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/** Controls (64 px and under) cast a faint, tight shadow; panels (160 px and over) a softer one. */
function restingShadow(shorterSide: number): Shadow {
  const panel = clamp((shorterSide - 64) / 96, 0, 1);
  return { y: lerp(7, 8, panel), sigma: lerp(2.2, 12, panel), alpha: lerp(0.012, 0.06, panel) };
}

export function resolveMaterial(
  appearance: Appearance,
  width: number,
  height: number,
  tintAmount: number,
  tint: Material["tint"],
): Material {
  const dark = appearance === "dark";
  const face = FACE[appearance];
  // The amount moves the face around the default: less frost and a fainter face towards clear,
  // more frost and a stronger face towards tinted.
  const t = tintAmount - 0.5;
  const range = 1 - (dark ? 0.3 : 0.5) * t;
  return {
    appearance,
    frost: face.frost * (1 + 0.8 * t),
    frostGamma: dark ? 0.8 : 1.4,
    ...RIM,
    lift: dark ? face.lift : clamp(face.lift * (1 + 0.5 * t), 0, 1),
    // Scale the whole curve so more tint can't invert the highlights.
    gain: face.gain * range,
    curve: face.curve * range,
    saturation: face.saturation * (1 - 0.4 * t),
    ...LIGHTING[appearance],
    shadow: restingShadow(Math.max(1, Math.min(width, height))),
    tint,
  };
}

/** How far the glass draws past its border box: its shadow. */
export function materialReach(material: Material): number {
  const { shadow } = material;
  return Math.ceil(Math.max(2, 2.5 * shadow.sigma + shadow.y));
}
