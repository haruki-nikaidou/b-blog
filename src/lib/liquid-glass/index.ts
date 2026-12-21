/**
 * Liquid glass for Astro and Svelte: a reimplementation of @moerat/liquid-glass's renderer and
 * motion on top of the page's fixed background.
 *
 * - Astro: mark elements with `data-lg="surface" | "button" | "tabs"` (and optionally
 *   `data-lg-tint="clear" | "default" | "tinted" | 0..1`), then call `mountGlass()` once.
 * - Svelte: `<button use:glass={{ kind: "button" }}>`.
 */

import type { TintAmount } from "./material";
import { attachGlass, type GlassKind, type GlassOptions } from "./scene";

export type { GlassKind, GlassOptions, TintAmount };

/** Svelte action. */
export function glass(element: HTMLElement, options: GlassOptions = {}): { destroy(): void } {
  return { destroy: attachGlass(element, options) };
}

function tintOf(value: string | undefined): TintAmount | undefined {
  if (value === undefined || value === "clear" || value === "default" || value === "tinted")
    return value;
  return Number.parseFloat(value);
}

/** Glass on every `[data-lg]` element under `root`. */
export function mountGlass(root: ParentNode = document): void {
  for (const element of root.querySelectorAll<HTMLElement>("[data-lg]")) {
    const kind = element.dataset.lg;
    attachGlass(element, {
      kind: kind === "button" || kind === "tabs" ? kind : "surface",
      tint: tintOf(element.dataset.lgTint),
    });
  }
}
