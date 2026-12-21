/**
 * The glass scene: every registered element gets a canvas inside it, and each frame the scene
 * measures where the elements are, steps their motion, and has the renderer draw their glass.
 *
 * The backdrop is the page's fixed background. The page describes it with custom properties on
 * the root, the same ones its CSS paints it from:
 *   --lg-backdrop-image: url(...);  --lg-backdrop-from / --lg-backdrop-to: the gradient under it;
 *   --lg-appearance: light | dark.
 * An element's own `--lg-tint` (any CSS color, its alpha the strength) colors its glass.
 *
 * Until an element's glass is first drawn (or without WebGL2), it carries no `data-lg-entered`
 * and its CSS fallback (a translucent background with `backdrop-filter`) shows instead.
 */

import { LensMachine, lensReach, type LensLayout } from "./lens";
import { parseColor } from "./color";
import { TabLabels } from "./labels";
import {
  materialReach,
  resolveMaterial,
  tintAmountOf,
  type Appearance,
  type TintAmount,
} from "./material";
import { clamp, fitRadii, PressMachine, pressReach, scaleRadii, type Radii, type Rect } from "./motion";
import { Renderer, type GlassLabels, type GlassShape, type SurfaceJob } from "./renderer";
import { createSpring, springTo, stepSpring } from "./spring";

export type GlassKind = "surface" | "button" | "tabs";

export interface GlassOptions {
  readonly kind?: GlassKind;
  readonly tint?: TintAmount;
}

/** CSS px painted past the top and bottom of the viewport, so fast scrolls find glass there. */
const MARGIN = 192;
const MAX_SCALE = 2;
/** The light a hovering pointer gathers in a button, as a share of a press's. */
const HOVER_LIGHT = 0.35;
const HOVER_SPRING = { dampingRatio: 1, response: 0.2 } as const;
/** A release this far outside a pressed button cancels its click, CSS px. */
const CANCEL_DISTANCE = 24;

interface Frame {
  readonly shapes: GlassShape[];
  readonly lens: boolean;
  readonly labels: GlassLabels | null;
  readonly moving: boolean;
}

interface Measure {
  readonly rect: DOMRect;
  readonly radii: Radii;
  readonly scale: number;
  readonly fontEpoch: number;
}

interface Controller {
  /** How far motion can carry the glass past the border box, CSS px. */
  reach(rect: DOMRect): number;
  frame(dt: number, now: number, measure: Measure): Frame;
  /** The glass is drawn: hand the labels over to it. */
  entered(): void;
  destroy(): void;
}

const restShape = (rect: Rect, radii: Radii): GlassShape => ({
  rect,
  radii,
  lift: 0,
  magnify: 1,
  alpha: 1,
  light: 0,
});

const localPoint = (element: HTMLElement, event: PointerEvent) => {
  const rect = element.getBoundingClientRect();
  return { x: event.clientX - rect.left, y: event.clientY - rect.top };
};

class SurfaceController implements Controller {
  reach(): number {
    return 0;
  }

  frame(_dt: number, _now: number, { rect, radii }: Measure): Frame {
    const body = { x: 0, y: 0, width: rect.width, height: rect.height };
    return { shapes: [restShape(body, radii)], lens: false, labels: null, moving: false };
  }

  entered(): void {}

  destroy(): void {}
}

/** A button grows under a press, a light gathers in it, and a dragging finger pulls it. */
class ButtonController implements Controller {
  private readonly press: PressMachine;
  private readonly hover = createSpring(0);
  private readonly face: HTMLElement | null;
  private pointer: number | null = null;
  private cancelClick = false;
  private readonly abort = new AbortController();

  constructor(
    element: HTMLElement,
    reduced: () => boolean,
    invalidate: () => void,
  ) {
    this.press = new PressMachine(reduced);
    this.face = element.querySelector<HTMLElement>(":scope > [data-lg-face]");
    const signal = this.abort.signal;
    element.addEventListener(
      "pointerdown",
      (event) => {
        if (event.button !== 0 || this.pointer !== null) return;
        this.pointer = event.pointerId;
        this.cancelClick = false;
        element.setPointerCapture(event.pointerId);
        this.press.press();
        this.press.move(localPoint(element, event));
        invalidate();
      },
      { signal },
    );
    element.addEventListener(
      "pointermove",
      (event) => {
        if (event.pointerId !== this.pointer) return;
        this.press.move(localPoint(element, event));
        invalidate();
      },
      { signal },
    );
    const release = (event: PointerEvent) => {
      if (event.pointerId !== this.pointer) return;
      this.pointer = null;
      const point = localPoint(element, event);
      const rect = element.getBoundingClientRect();
      // Like a native control, letting go well outside it doesn't activate it.
      this.cancelClick =
        point.x < -CANCEL_DISTANCE ||
        point.y < -CANCEL_DISTANCE ||
        point.x > rect.width + CANCEL_DISTANCE ||
        point.y > rect.height + CANCEL_DISTANCE;
      this.press.release();
      invalidate();
    };
    element.addEventListener("pointerup", release, { signal });
    element.addEventListener("pointercancel", release, { signal });
    element.addEventListener(
      "click",
      (event) => {
        if (!this.cancelClick) return;
        this.cancelClick = false;
        event.preventDefault();
        event.stopImmediatePropagation();
      },
      { signal, capture: true },
    );
    const hover = (on: boolean) => (event: PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      springTo(this.hover, on ? 1 : 0, HOVER_SPRING);
      invalidate();
    };
    element.addEventListener("pointerenter", hover(true), { signal });
    element.addEventListener("pointerleave", hover(false), { signal });
    element.addEventListener("dragstart", (event) => event.preventDefault(), { signal });
  }

  reach(rect: DOMRect): number {
    return pressReach(rect.width, rect.height);
  }

  frame(dt: number, _now: number, { rect, radii }: Measure): Frame {
    this.press.size(rect.width, rect.height);
    const frame = this.press.advance(dt);
    stepSpring(this.hover, dt);
    const body = frame.body;
    if (this.face) {
      const dx = body.x + body.width / 2 - rect.width / 2;
      const dy = body.y + body.height / 2 - rect.height / 2;
      const moved = Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01 || Math.abs(frame.scale - 1) > 1e-4;
      // The label rides with the glass as it grows and follows the finger.
      this.face.style.transform = moved
        ? `translate(${dx.toFixed(2)}px, ${dy.toFixed(2)}px) scale(${frame.scale.toFixed(4)})`
        : "";
    }
    const shape = {
      ...restShape(body, fitRadii(scaleRadii(radii, frame.scale), body)),
      light: Math.max(frame.light, this.hover.value * HOVER_LIGHT),
    };
    return { shapes: [shape], lens: false, labels: null, moving: frame.moving || this.hover.active };
  }

  entered(): void {}

  destroy(): void {
    this.abort.abort();
    if (this.face) this.face.style.transform = "";
  }
}

/**
 * A tab bar: the current tab sits on a pill; a press lifts it into a lens that magnifies the
 * labels, can be dragged between tabs and settles on the nearest one. Tabs are links: a tap
 * follows its link as usual, a drag follows the tab it settles on.
 */
class TabsController implements Controller {
  private readonly tabs: HTMLAnchorElement[];
  private readonly lens: LensMachine;
  private readonly labels = new TabLabels();
  private pointer: number | null = null;
  private captured = false;
  private layout: LensLayout;
  private readonly abort = new AbortController();

  constructor(
    private readonly element: HTMLElement,
    reduced: () => boolean,
    invalidate: () => void,
  ) {
    this.tabs = [...element.querySelectorAll<HTMLAnchorElement>("[data-lg-tab]")];
    this.layout = this.measureLayout(element.getBoundingClientRect());
    this.lens = new LensMachine(this.layout, this.current(), reduced);
    const signal = this.abort.signal;
    const tabAt = (event: Event) => {
      const tab = (event.target as Element | null)?.closest?.("[data-lg-tab]");
      return tab ? this.tabs.indexOf(tab as HTMLAnchorElement) : -1;
    };
    element.addEventListener(
      "pointerdown",
      (event) => {
        const plain = !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey;
        const index = tabAt(event);
        if (event.button !== 0 || !plain || index < 0 || this.pointer !== null) return;
        this.pointer = event.pointerId;
        this.lens.press(index, localPoint(element, event), performance.now());
        invalidate();
      },
      { signal },
    );
    element.addEventListener(
      "pointermove",
      (event) => {
        if (event.pointerId === this.pointer) {
          this.lens.move(localPoint(element, event));
          // Hold on to the pointer only once it drags, so a tap still clicks the link.
          if (this.lens.dragging && !this.captured) {
            element.setPointerCapture(event.pointerId);
            this.captured = true;
          }
        } else if (event.pointerType === "mouse") {
          const index = tabAt(event);
          this.lens.setHover(index < 0 ? null : index);
        }
        invalidate();
      },
      { signal },
    );
    element.addEventListener(
      "pointerup",
      (event) => {
        if (event.pointerId !== this.pointer) return;
        const dragged = this.lens.dragging;
        const selected = this.lens.release(true, performance.now());
        this.pointer = null;
        this.captured = false;
        const tab = this.tabs[selected];
        // A tap clicks the link itself; a drag lands on whichever tab the lens settles on.
        if (dragged && tab && selected !== this.current()) {
          if (tab.target === "_blank") window.open(tab.href, "_blank", "noopener");
          else window.location.assign(tab.href);
        }
        invalidate();
      },
      { signal },
    );
    element.addEventListener(
      "pointercancel",
      (event) => {
        if (event.pointerId !== this.pointer) return;
        this.lens.release(false, performance.now());
        this.pointer = null;
        this.captured = false;
        invalidate();
      },
      { signal },
    );
    element.addEventListener(
      "pointerleave",
      () => {
        this.lens.setHover(null);
        invalidate();
      },
      { signal },
    );
    element.addEventListener("dragstart", (event) => event.preventDefault(), { signal });
    // Back from another page, the bar shows that page's tab until it is reset.
    window.addEventListener(
      "pageshow",
      (event) => {
        if (!event.persisted) return;
        this.lens.select(this.current());
        invalidate();
      },
      { signal },
    );
  }

  private current(): number {
    return this.tabs.findIndex((tab) => tab.getAttribute("aria-current") === "page");
  }

  private measureLayout(rect: DOMRect): LensLayout {
    return {
      bar: { x: 0, y: 0, width: rect.width, height: rect.height },
      segments: this.tabs.map((tab) => {
        const r = tab.getBoundingClientRect();
        return { x: r.left - rect.left, y: r.top - rect.top, width: r.width, height: r.height };
      }),
    };
  }

  reach(): number {
    return lensReach(this.layout);
  }

  frame(dt: number, now: number, { rect, radii, scale, fontEpoch }: Measure): Frame {
    const layout = this.measureLayout(rect);
    if (JSON.stringify(layout) !== JSON.stringify(this.layout)) {
      this.layout = layout;
      this.lens.setLayout(layout);
    }
    const frame = this.lens.advance(dt, now);
    const bar = layout.bar;
    // Pills are concentric with the bar: its corners less the pill's inset.
    const pillRadii = (pill: Rect): Radii => {
      const inset = Math.max(0, Math.min(pill.y - bar.y, bar.y + bar.height - pill.y - pill.height));
      const half = Math.min(pill.width, pill.height) / 2;
      return radii.map((r) => clamp(r - inset, 0, half)) as Radii;
    };
    const shapes: GlassShape[] = [restShape(bar, radii)];
    const lensed = frame.lensAlpha > 0.001;
    if (lensed) {
      const half = Math.min(frame.lens.width, frame.lens.height) / 2;
      shapes.push({
        rect: frame.lens,
        radii: [half, half, half, half],
        lift: frame.lift,
        magnify: frame.magnify,
        alpha: frame.lensAlpha,
        light: 0,
      });
    }
    if (frame.hoverPill)
      shapes.push({ ...restShape(frame.hoverPill, pillRadii(frame.hoverPill)), alpha: frame.hoverAlpha });
    // Always last, even when faded out: the last pill is the one whose labels take the accent.
    shapes.push({ ...restShape(frame.pill, pillRadii(frame.pill)), alpha: frame.pillAlpha });
    this.labels.update(this.element, this.tabs, rect, scale, fontEpoch);
    return { shapes, lens: lensed, labels: this.labels, moving: frame.moving };
  }

  entered(): void {
    this.element.setAttribute("data-lg-labels", "");
  }

  destroy(): void {
    this.abort.abort();
  }
}

interface Surface {
  readonly element: HTMLElement;
  readonly canvas: HTMLCanvasElement;
  readonly context: CanvasRenderingContext2D;
  readonly controller: Controller;
  readonly tint: number;
  entered: boolean;
}

/** Corner radii from computed style, in px (percentages of the border box resolved). */
function radiiOf(style: CSSStyleDeclaration, rect: DOMRect): Radii {
  const corner = (value: string, size: number) => {
    const first = value.split(" ")[0] ?? "0";
    const number = Number.parseFloat(first);
    if (!Number.isFinite(number)) return 0;
    return first.endsWith("%") ? (number / 100) * size : number;
  };
  const side = Math.min(rect.width, rect.height);
  return fitRadii(
    [
      corner(style.borderTopLeftRadius, side),
      corner(style.borderTopRightRadius, side),
      corner(style.borderBottomRightRadius, side),
      corner(style.borderBottomLeftRadius, side),
    ],
    { x: 0, y: 0, width: rect.width, height: rect.height },
  );
}

class Scene {
  private renderer: Renderer | null = null;
  private readonly surfaces = new Map<HTMLElement, Surface>();
  private readonly images = new Map<
    string,
    { readonly image: HTMLImageElement; state: "loading" | "ready" | "failed" }
  >();
  private readonly reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  private readonly probe = document.createElement("div");
  private readonly resize = new ResizeObserver(() => this.invalidate());
  private requested = 0;
  private lastFrame: number | null = null;
  private fontEpoch = 0;

  constructor() {
    try {
      this.renderer = this.createRenderer();
    } catch (error) {
      console.warn(error);
      return;
    }
    // Measures the fixed layer the page's background is painted on.
    this.probe.setAttribute("aria-hidden", "true");
    this.probe.style.cssText = "position:fixed;inset:0;visibility:hidden;pointer-events:none;z-index:-2";
    document.body.append(this.probe);
    this.resize.observe(document.body);
    const invalidate = () => this.invalidate();
    addEventListener("scroll", invalidate, { passive: true });
    addEventListener("resize", invalidate);
    addEventListener("load", invalidate);
    this.reducedMotion.addEventListener("change", invalidate);
    document.fonts.addEventListener("loadingdone", () => {
      this.fontEpoch += 1;
      this.invalidate();
    });
    new MutationObserver(invalidate).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style"],
    });
  }

  private createRenderer(): Renderer {
    const renderer = new Renderer();
    renderer.canvas.addEventListener("webglcontextlost", (event) => {
      event.preventDefault();
      this.renderer = null;
      // Back to the CSS fallback until the context returns.
      for (const surface of this.surfaces.values()) this.leave(surface);
    });
    renderer.canvas.addEventListener("webglcontextrestored", () => {
      this.renderer = this.createRenderer();
      this.invalidate();
    });
    return renderer;
  }

  register(element: HTMLElement, options: GlassOptions): () => void {
    if (!this.renderer || this.surfaces.has(element)) return () => {};
    const canvas = document.createElement("canvas");
    canvas.setAttribute("data-lg-canvas", "");
    canvas.setAttribute("aria-hidden", "true");
    const context = canvas.getContext("2d");
    if (!context) return () => {};
    const reduced = () => this.reducedMotion.matches;
    const invalidate = () => this.invalidate();
    const kind = options.kind ?? "surface";
    const controller =
      kind === "button"
        ? new ButtonController(element, reduced, invalidate)
        : kind === "tabs"
          ? new TabsController(element, reduced, invalidate)
          : new SurfaceController();
    element.prepend(canvas);
    element.setAttribute("data-lg-surface", "");
    this.surfaces.set(element, {
      element,
      canvas,
      context,
      controller,
      tint: tintAmountOf(options.tint),
      entered: false,
    });
    this.resize.observe(element);
    this.invalidate();
    return () => {
      const surface = this.surfaces.get(element);
      if (!surface) return;
      this.surfaces.delete(element);
      this.resize.unobserve(element);
      surface.controller.destroy();
      surface.canvas.remove();
      this.leave(surface);
      element.removeAttribute("data-lg-surface");
    };
  }

  private leave(surface: Surface): void {
    surface.entered = false;
    surface.element.removeAttribute("data-lg-entered");
    surface.element.removeAttribute("data-lg-labels");
  }

  invalidate(): void {
    if (this.requested || !this.renderer) return;
    this.requested = requestAnimationFrame((now) => {
      this.requested = 0;
      this.frame(now);
    });
  }

  /**
   * The image behind `url` once decoded: undefined while it loads, null if it failed. Only a
   * decoded image is drawn: one merely loaded may still paint as nothing.
   */
  private image(url: string): HTMLImageElement | null | undefined {
    let entry = this.images.get(url);
    if (!entry) {
      const image = new Image();
      image.src = url;
      const created = { image, state: "loading" as "loading" | "ready" | "failed" };
      this.images.set(url, created);
      image.decode().then(
        () => {
          created.state = "ready";
          this.invalidate();
        },
        () => {
          created.state = "failed";
          this.invalidate();
        },
      );
      entry = created;
    }
    if (entry.state === "loading") return undefined;
    return entry.state === "ready" ? entry.image : null;
  }

  /** How many registered surfaces enclose `element`. */
  private levelOf(element: HTMLElement): number {
    let level = 0;
    for (let node = element.parentElement; node; node = node.parentElement)
      if (this.surfaces.has(node)) level += 1;
    return level;
  }

  private frame(now: number): void {
    const renderer = this.renderer;
    if (!renderer) return;
    const dt = this.lastFrame === null ? 1 / 60 : Math.min(0.1, (now - this.lastFrame) / 1000);
    this.lastFrame = null;

    const root = getComputedStyle(document.documentElement);
    const url = /url\(\s*["']?([^"')]+)["']?\s*\)/.exec(root.getPropertyValue("--lg-backdrop-image"))?.[1];
    const image = url ? this.image(url) : null;
    // Keep what is shown until the backdrop is ready, rather than flash a bare gradient.
    if (image === undefined) return;
    const appearance: Appearance =
      root.getPropertyValue("--lg-appearance").trim() === "dark" ? "dark" : "light";
    const from = root.getPropertyValue("--lg-backdrop-from").trim() || "#fff";
    const to = root.getPropertyValue("--lg-backdrop-to").trim() || from;

    const viewport = this.probe.getBoundingClientRect();
    const scale = Math.min(MAX_SCALE, Math.max(1, devicePixelRatio || 1));
    const html = document.documentElement;
    const top = html.getBoundingClientRect().top;
    // Canvases stay inside the document, so they never add to its scrollable area.
    const page = { left: 0, right: html.clientWidth, top, bottom: top + html.scrollHeight };
    const band = { top: -MARGIN, bottom: viewport.height + MARGIN };

    const jobs: SurfaceJob[] = [];
    const drawn: Surface[] = [];
    let moving = false;
    let maxWidth = 1;
    let maxHeight = 1;
    for (const surface of this.surfaces.values()) {
      const { element, canvas } = surface;
      const rect = element.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1 || !element.isConnected) continue;
      const style = getComputedStyle(element);
      const tint = style.getPropertyValue("--lg-tint").trim();
      const material = resolveMaterial(
        appearance,
        rect.width,
        rect.height,
        surface.tint,
        tint ? parseColor(tint) : null,
      );
      const reach = Math.max(materialReach(material), surface.controller.reach(rect));
      const left = Math.max(page.left, rect.left - reach);
      const right = Math.min(page.right, rect.right + reach);
      const extTop = Math.max(page.top, rect.top - reach);
      const extBottom = Math.min(page.bottom, rect.bottom + reach);
      // Motion still steps offscreen, so a release finishes even out of view.
      const radii = radiiOf(style, rect);
      const frame = surface.controller.frame(dt, now, {
        rect,
        radii,
        scale,
        fontEpoch: this.fontEpoch,
      });
      moving ||= frame.moving;
      if (right <= left || extBottom <= band.top || extTop >= band.bottom) continue;

      // Over a tall element the canvas covers only the band around the viewport, sliding along.
      const height = Math.min(extBottom - extTop, band.bottom - band.top);
      const y = clamp(band.top, extTop, extBottom - height);
      const clip = { x: left - rect.left, y: y - rect.top, width: right - left, height };
      const pixelWidth = Math.max(1, Math.round(clip.width * scale));
      const pixelHeight = Math.max(1, Math.round(clip.height * scale));
      if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
      }
      canvas.style.width = `${clip.width}px`;
      canvas.style.height = `${clip.height}px`;
      // Positioned against the padding box.
      canvas.style.left = `${clip.x - element.clientLeft}px`;
      canvas.style.top = `${clip.y - element.clientTop}px`;
      maxWidth = Math.max(maxWidth, pixelWidth);
      maxHeight = Math.max(maxHeight, pixelHeight);
      jobs.push({
        level: this.levelOf(element),
        box: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
        clip,
        material,
        shapes: frame.shapes,
        lens: frame.lens,
        labels: frame.labels,
        output: surface.context,
      });
      drawn.push(surface);
    }

    renderer.render({
      width: viewport.width,
      height: viewport.height,
      scale,
      maxOutput: {
        width: Math.max(maxWidth, Math.ceil(viewport.width * scale)),
        height: Math.max(maxHeight, Math.ceil((viewport.height + 2 * MARGIN) * scale)),
      },
      backdrop: { key: `${url ?? ""}|${from}|${to}`, from, to, image },
      jobs,
    });
    for (const surface of drawn) {
      if (surface.entered) continue;
      surface.entered = true;
      surface.element.setAttribute("data-lg-entered", "");
      surface.controller.entered();
    }
    if (moving) {
      this.lastFrame = now;
      this.invalidate();
    }
  }
}

let scene: Scene | null = null;

/** Glass on `element`; returns how to take it off. The first call starts the scene. */
export function attachGlass(element: HTMLElement, options: GlassOptions = {}): () => void {
  // Without transparency the CSS fallback draws solid surfaces instead.
  if (matchMedia("(prefers-reduced-transparency: reduce)").matches) return () => {};
  scene ??= new Scene();
  return scene.register(element, options);
}
