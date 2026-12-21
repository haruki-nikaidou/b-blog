/**
 * The WebGL2 side of the scene. One frame:
 *
 * 1. Backdrop: the page's fixed background (a gradient under a cover-fitted image), painted
 *    once per viewport size and theme, and its frost.
 * 2. Levels: glass nested in glass reads the level below. Level 0 reads the backdrop; level L
 *    reads a composite of level L - 1's backdrop with level L - 1's glass drawn over it.
 * 3. Each surface is drawn into a slot of a shared GL canvas, then copied into its own canvas,
 *    which sits inside the element so it scrolls with it natively.
 *
 * Text, links and buttons stay in the DOM; only the glass under them is drawn here.
 */

import {
  createProgram,
  createTarget,
  createTexture,
  deleteTarget,
  FrostCache,
  type Frost,
  type GL,
  type Target,
} from "./gl";
import type { Material } from "./material";
import type { Radii, Rect } from "./motion";
import { GLASS_FRAG, MAX_SHAPES } from "./shaders";

export interface GlassShape {
  readonly rect: Rect;
  readonly radii: Radii;
  readonly lift: number;
  readonly magnify: number;
  readonly alpha: number;
  readonly light: number;
}

/** Labels drawn inside the glass, so a lens can magnify and fringe them. */
export interface GlassLabels {
  /** Covers the border box at the device pixel ratio. */
  readonly canvas: HTMLCanvasElement;
  /** Bumped when the canvas is repainted. */
  readonly version: number;
  /** The selected label's ink, straight RGBA 0..1. */
  readonly selection: readonly [number, number, number, number];
}

export interface SurfaceJob {
  readonly level: number;
  /** The border box in viewport CSS px. */
  readonly box: Rect;
  /** The local CSS px the output canvas covers (local: 0, 0 at the border box's top left). */
  readonly clip: Rect;
  readonly material: Material;
  /** The body, then the lens if `lens`, then the pills (a hover pill before the selection). */
  readonly shapes: readonly GlassShape[];
  readonly lens: boolean;
  readonly labels: GlassLabels | null;
  /** Sized to the clip at the device pixel ratio. */
  readonly output: CanvasRenderingContext2D;
}

export interface Backdrop {
  /** What decides the pixels: a change repaints the backdrop. */
  readonly key: string;
  readonly from: string;
  readonly to: string;
  readonly image: HTMLImageElement | null;
}

export interface View {
  /** The viewport, CSS px. */
  readonly width: number;
  readonly height: number;
  /** Device px per CSS px. */
  readonly scale: number;
  /** The largest output canvas, device px. */
  readonly maxOutput: { readonly width: number; readonly height: number };
  readonly backdrop: Backdrop;
  readonly jobs: readonly SurfaceJob[];
}

const GLASS_UNIFORMS = [
  "uFragToLocal",
  "uLocalToBackdrop",
  "uLocalToFrost",
  "uPixel",
  "uBackdrop",
  "uFrost",
  "uInvFrostGamma",
  "uLabels",
  "uLabeled",
  "uSelectionColor",
  "uLabelMap",
  "uLensEnd",
  "uPillEnd",
  "uBox",
  "uRadii",
  "uSplits",
  "uShape",
  "uShapeLight",
  "uOptics",
  "uParams",
  "uFace",
  "uLighting",
  "uLight",
  "uShadow",
  "uTint",
  "uOpacity",
] as const;

const UNIT_BACKDROP = 0;
const UNIT_FROST = 1;
const UNIT_LABELS = 2;

interface Slot {
  readonly job: SurfaceJob;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export class Renderer {
  readonly canvas = document.createElement("canvas");
  private readonly gl: GL;
  private readonly glass;
  private readonly frost: FrostCache;
  private readonly empty: WebGLTexture;
  private readonly paint = document.createElement("canvas");
  private backdrop: Target | null = null;
  private backdropKey = "";
  private readonly composites: [Target | null, Target | null] = [null, null];
  private readonly labelTextures = new WeakMap<
    HTMLCanvasElement,
    { texture: WebGLTexture; version: number }
  >();
  private readonly box = new Float32Array(MAX_SHAPES * 4);
  private readonly radii = new Float32Array(MAX_SHAPES * 4);
  private readonly splits = new Float32Array(MAX_SHAPES * 4);
  private readonly shape = new Float32Array(MAX_SHAPES * 4);
  private readonly light = new Float32Array(MAX_SHAPES);

  constructor() {
    const gl = this.canvas.getContext("webgl2", {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      // The canvas is never composited; its pixels are copied out within the frame.
      preserveDrawingBuffer: true,
    });
    if (!gl) throw new Error("liquid-glass: WebGL2 is unavailable");
    this.gl = gl;
    this.glass = createProgram(gl, GLASS_FRAG, GLASS_UNIFORMS);
    this.frost = new FrostCache(gl);
    this.empty = createTexture(gl);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    gl.useProgram(this.glass.program);
    const { u } = this.glass;
    gl.uniform1i(u.uBackdrop, UNIT_BACKDROP);
    gl.uniform1i(u.uFrost, UNIT_FROST);
    gl.uniform1i(u.uLabels, UNIT_LABELS);
    gl.uniform2f(u.uLight, 0, -1);
    gl.uniform1f(u.uOpacity, 1);
  }

  render(view: View): void {
    const gl = this.gl;
    const width = Math.ceil(view.maxOutput.width);
    const height = Math.ceil(view.maxOutput.height);
    if (this.canvas.width < width || this.canvas.height < height) {
      this.canvas.width = Math.max(this.canvas.width, width);
      this.canvas.height = Math.max(this.canvas.height, height);
    }
    let source = this.paintBackdrop(view);
    // Frost is cached per source buffer: the backdrop, or one of the two composites.
    let frostSlot = "backdrop";

    const levels = [...new Set(view.jobs.map((job) => job.level))].sort((a, b) => a - b);
    let slots: Slot[] = [];
    let cursor = { x: 0, y: 0, row: 0 };
    for (const [index, level] of levels.entries()) {
      const jobs = view.jobs.filter((job) => job.level === level);
      for (const job of jobs) {
        const slotWidth = Math.min(job.output.canvas.width, this.canvas.width);
        const slotHeight = Math.min(job.output.canvas.height, this.canvas.height);
        if (cursor.x + slotWidth > this.canvas.width) cursor = { x: 0, y: cursor.y + cursor.row, row: 0 };
        if (cursor.y + slotHeight > this.canvas.height) {
          this.copyOut(slots);
          slots = [];
          cursor = { x: 0, y: 0, row: 0 };
        }
        const slot = { job, x: cursor.x, y: cursor.y, width: slotWidth, height: slotHeight };
        this.drawSlot(view, slot, source, frostSlot);
        slots.push(slot);
        cursor.x += slotWidth;
        cursor.row = Math.max(cursor.row, slotHeight);
      }
      if (index < levels.length - 1) {
        const which = index % 2 === 0 ? 0 : 1;
        source = this.composite(view, jobs, source, frostSlot, which);
        frostSlot = `composite${which}`;
      }
    }
    this.copyOut(slots);
    gl.flush();
  }

  /** The fixed page background, cover-fitted like `background-size: cover` centred. */
  private paintBackdrop(view: View): Target {
    const gl = this.gl;
    const width = Math.max(1, Math.round(view.width * view.scale));
    const height = Math.max(1, Math.round(view.height * view.scale));
    const key = `${view.backdrop.key}|${width}x${height}`;
    if (this.backdrop && this.backdropKey === key) return this.backdrop;
    if (!this.backdrop || this.backdrop.width !== width || this.backdrop.height !== height) {
      deleteTarget(gl, this.backdrop);
      this.backdrop = createTarget(gl, width, height);
    }
    const { paint } = this;
    paint.width = width;
    paint.height = height;
    const context = paint.getContext("2d");
    if (!context) throw new Error("liquid-glass: 2D canvas is unavailable");
    const gradient = context.createLinearGradient(0, 0, width, 0);
    gradient.addColorStop(0, view.backdrop.from);
    gradient.addColorStop(1, view.backdrop.to);
    context.fillStyle = gradient;
    context.fillRect(0, 0, width, height);
    const image = view.backdrop.image;
    if (image && image.naturalWidth > 0) {
      const fit = Math.max(width / image.naturalWidth, height / image.naturalHeight);
      const w = image.naturalWidth * fit;
      const h = image.naturalHeight * fit;
      context.drawImage(image, (width - w) / 2, (height - h) / 2, w, h);
    }
    gl.bindTexture(gl.TEXTURE_2D, this.backdrop.texture);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, paint);
    // Release the 2D canvas's memory; the texture keeps the pixels.
    paint.width = paint.height = 1;
    this.backdrop.version += 1;
    this.backdropKey = key;
    return this.backdrop;
  }

  /** `source` with the glass of `jobs` drawn over it, for the next level to read. */
  private composite(
    view: View,
    jobs: readonly SurfaceJob[],
    source: Target,
    frostSlot: string,
    which: 0 | 1,
  ): Target {
    const gl = this.gl;
    // Frost first: computing it rebinds framebuffers and state.
    const frosts = jobs.map((job) => this.frostOf(view, job, source, frostSlot));
    let target = this.composites[which];
    if (!target || target.width !== source.width || target.height !== source.height) {
      deleteTarget(gl, target);
      target = createTarget(gl, source.width, source.height);
      this.composites[which] = target;
    }
    gl.disable(gl.SCISSOR_TEST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, source.framebuffer);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, target.framebuffer);
    gl.blitFramebuffer(0, 0, source.width, source.height, 0, 0, target.width, target.height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
    gl.viewport(0, 0, target.width, target.height);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.enable(gl.SCISSOR_TEST);
    const kx = view.width / target.width;
    const ky = view.height / target.height;
    for (const [i, job] of jobs.entries()) {
      // Rows are stored top first, so local = fragment * k - box position.
      const x0 = Math.max(0, Math.floor((job.box.x + job.clip.x) / kx));
      const y0 = Math.max(0, Math.floor((job.box.y + job.clip.y) / ky));
      const x1 = Math.min(target.width, Math.ceil((job.box.x + job.clip.x + job.clip.width) / kx));
      const y1 = Math.min(target.height, Math.ceil((job.box.y + job.clip.y + job.clip.height) / ky));
      if (x1 <= x0 || y1 <= y0) continue;
      gl.scissor(x0, y0, x1 - x0, y1 - y0);
      this.drawGlass(view, job, source, frosts[i]!, [kx, ky, -job.box.x, -job.box.y], kx);
    }
    gl.disable(gl.BLEND);
    target.version += 1;
    return target;
  }

  private drawSlot(view: View, slot: Slot, source: Target, frostSlot: string): void {
    const gl = this.gl;
    const { job } = slot;
    const frost = this.frostOf(view, job, source, frostSlot);
    const height = this.canvas.height;
    const kx = job.clip.width / slot.width;
    const ky = job.clip.height / slot.height;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, height);
    gl.disable(gl.BLEND);
    gl.enable(gl.SCISSOR_TEST);
    // The canvas is bottom row first: flip y so the slot's top row is local clip.y.
    gl.scissor(slot.x, height - slot.y - slot.height, slot.width, slot.height);
    const fragToLocal = [kx, -ky, job.clip.x - slot.x * kx, job.clip.y + (height - slot.y) * ky] as const;
    this.drawGlass(view, job, source, frost, fragToLocal, kx);
  }

  private frostOf(view: View, job: SurfaceJob, source: Target, frostSlot: string): Frost {
    const { frost, frostGamma } = job.material;
    return this.frost.frost(frostSlot, source, view.width, view.height, frost, frostGamma);
  }

  private drawGlass(
    view: View,
    job: SurfaceJob,
    source: Target,
    frost: Frost,
    fragToLocal: readonly [number, number, number, number],
    pixel: number,
  ): void {
    const gl = this.gl;
    const { u } = this.glass;
    const { material, box } = job;
    gl.useProgram(this.glass.program);
    gl.uniform4f(u.uFragToLocal, fragToLocal[0], fragToLocal[1], fragToLocal[2], fragToLocal[3]);
    gl.uniform1f(u.uPixel, pixel);
    gl.uniform4f(u.uLocalToBackdrop, 1 / view.width, 1 / view.height, box.x / view.width, box.y / view.height);
    const [fx, fy] = frost.uvScale;
    gl.uniform4f(u.uLocalToFrost, fx, fy, box.x * fx, box.y * fy);
    gl.activeTexture(gl.TEXTURE0 + UNIT_BACKDROP);
    gl.bindTexture(gl.TEXTURE_2D, source.texture);
    gl.activeTexture(gl.TEXTURE0 + UNIT_FROST);
    gl.bindTexture(gl.TEXTURE_2D, frost.texture);
    gl.uniform1f(u.uInvFrostGamma, 1 / material.frostGamma);

    gl.activeTexture(gl.TEXTURE0 + UNIT_LABELS);
    const labels = job.labels;
    if (labels) {
      gl.bindTexture(gl.TEXTURE_2D, this.labelTexture(labels));
      const [r, g, b, a] = labels.selection;
      gl.uniform4f(u.uSelectionColor, r, g, b, a);
      gl.uniform4f(u.uLabelMap, 1 / box.width, 1 / box.height, 0, 0);
      gl.uniform1i(u.uLabeled, 2);
    } else {
      gl.bindTexture(gl.TEXTURE_2D, this.empty);
      gl.uniform1i(u.uLabeled, 0);
    }

    const count = Math.min(job.shapes.length, MAX_SHAPES);
    for (let i = 0; i < count; i += 1) {
      const shape = job.shapes[i]!;
      const o = i * 4;
      const hx = shape.rect.width / 2;
      const hy = shape.rect.height / 2;
      this.box.set([shape.rect.x + hx, shape.rect.y + hy, hx, hy], o);
      const [r0, r1, r2, r3] = shape.radii;
      this.radii.set(shape.radii, o);
      // Which corner owns a point: split proportionally between unequal radii.
      const even = r0 >= 1e-3 && r0 === r1 && r0 === r2 && r0 === r3;
      this.splits.set(
        even
          ? [0, 0, 0, 0]
          : [
              hy * ((2 * r0) / Math.max(r0 + r3, 1e-3) - 1),
              hy * ((2 * r1) / Math.max(r1 + r2, 1e-3) - 1),
              hx * ((2 * r0) / Math.max(r0 + r1, 1e-3) - 1),
              hx * ((2 * r3) / Math.max(r3 + r2, 1e-3) - 1),
            ],
        o,
      );
      this.shape.set([Math.min(1, Math.max(0, shape.lift)), shape.magnify > 0 ? shape.magnify : 1, Math.min(1, shape.alpha), 0], o);
      this.light[i] = Math.min(1, Math.max(0, shape.light));
    }
    gl.uniform1i(u.uLensEnd, job.lens ? 2 : 1);
    gl.uniform1i(u.uPillEnd, count);
    gl.uniform4fv(u.uBox, this.box, 0, count * 4);
    gl.uniform4fv(u.uRadii, this.radii, 0, count * 4);
    gl.uniform4fv(u.uSplits, this.splits, 0, count * 4);
    gl.uniform4fv(u.uShape, this.shape, 0, count * 4);
    gl.uniform1fv(u.uShapeLight, this.light, 0, count);

    const dark = material.appearance === "dark";
    gl.uniform4f(u.uOptics, dark ? 1 : 0, material.bezel, material.pull, material.falloff);
    gl.uniform3f(u.uParams, 0, 0, material.shadow.alpha);
    gl.uniform4f(u.uFace, material.lift, material.gain, material.curve, material.saturation);
    gl.uniform4f(u.uLighting, material.shine, material.sheen, material.hairline, material.hairlineCap);
    gl.uniform3f(u.uShadow, material.shadow.y, material.shadow.sigma, 0);
    const [tr, tg, tb, ta] = material.tint ?? [0, 0, 0, 0];
    gl.uniform4f(u.uTint, tr, tg, tb, ta);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private labelTexture(labels: GlassLabels): WebGLTexture {
    const gl = this.gl;
    let held = this.labelTextures.get(labels.canvas);
    if (!held) {
      held = { texture: createTexture(gl), version: -1 };
      this.labelTextures.set(labels.canvas, held);
    }
    gl.bindTexture(gl.TEXTURE_2D, held.texture);
    if (held.version !== labels.version) {
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, labels.canvas);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      held.version = labels.version;
    }
    return held.texture;
  }

  /** Copy each drawn slot into its surface's own canvas. */
  private copyOut(slots: readonly Slot[]): void {
    for (const slot of slots) {
      const context = slot.job.output;
      context.globalCompositeOperation = "copy";
      context.drawImage(this.canvas, slot.x, slot.y, slot.width, slot.height, 0, 0, slot.width, slot.height);
    }
  }
}
