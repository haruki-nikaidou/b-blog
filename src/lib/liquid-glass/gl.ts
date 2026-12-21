/** Small WebGL2 helpers: programs, render targets and the frost (blurred backdrop). */

import { FROST_BLUR_FRAG, FROST_DOWN_FRAG, FULLSCREEN_VERT } from "./shaders";

export type GL = WebGL2RenderingContext;

/** A texture with a framebuffer to render into it. Rows are stored top first. */
export interface Target {
  readonly texture: WebGLTexture;
  readonly framebuffer: WebGLFramebuffer;
  readonly width: number;
  readonly height: number;
  /** Bumped whenever the contents change, so caches derived from it know to recompute. */
  version: number;
}

function compile(gl: GL, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error("liquid-glass: createShader failed");
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost())
    throw new Error(`liquid-glass: shader failed to compile\n${gl.getShaderInfoLog(shader)}`);
  return shader;
}

export interface Program<U extends string> {
  readonly program: WebGLProgram;
  readonly u: Record<U, WebGLUniformLocation | null>;
}

export function createProgram<U extends string>(
  gl: GL,
  fragment: string,
  names: readonly U[],
): Program<U> {
  const program = gl.createProgram();
  if (!program) throw new Error("liquid-glass: createProgram failed");
  const vs = compile(gl, gl.VERTEX_SHADER, FULLSCREEN_VERT);
  const fs = compile(gl, gl.FRAGMENT_SHADER, fragment);
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost())
    throw new Error(`liquid-glass: program failed to link\n${gl.getProgramInfoLog(program)}`);
  const u = {} as Record<U, WebGLUniformLocation | null>;
  for (const name of names) u[name] = gl.getUniformLocation(program, name);
  return { program, u };
}

export function createTexture(gl: GL): WebGLTexture {
  const texture = gl.createTexture();
  if (!texture) throw new Error("liquid-glass: createTexture failed");
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return texture;
}

export function createTarget(gl: GL, width: number, height: number): Target {
  const texture = createTexture(gl);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, width, height);
  const framebuffer = gl.createFramebuffer();
  if (!framebuffer) throw new Error("liquid-glass: createFramebuffer failed");
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
  return { texture, framebuffer, width, height, version: 0 };
}

export function deleteTarget(gl: GL, target: Target | null): void {
  if (!target) return;
  gl.deleteTexture(target.texture);
  gl.deleteFramebuffer(target.framebuffer);
}

// ---------------------------------------------------------------------------------------------
// Frost: a blurred copy of a backdrop, computed on a grid of cells a few CSS px wide.
// ---------------------------------------------------------------------------------------------

const MAX_CELL = 4;
const CELLS_PER_SIGMA = 2.5;
const MAX_TAPS = 16;

/** The cell size, CSS px: as large as allowed while the taps still span 2.5 sigma. */
function frostCell(sigma: number): number {
  const cell = Math.min(MAX_CELL, Math.max(1, sigma / CELLS_PER_SIGMA));
  return Math.max(cell, (2.5 * sigma) / MAX_TAPS);
}

export interface Frost {
  readonly texture: WebGLTexture;
  /** CSS px of the viewport to frost uv: uv = px * scale. */
  readonly uvScale: readonly [number, number];
}

interface FrostEntry {
  readonly blurred: Target;
  readonly frost: Frost;
  readonly taps: number;
  readonly weights: Float32Array;
  readonly cell: number;
  source: Target | null;
  sourceVersion: number;
}

export class FrostCache {
  private readonly down;
  private readonly blur;
  private readonly entries = new Map<string, FrostEntry>();
  private readonly scratch = new Map<string, { down: Target; across: Target }>();

  constructor(private readonly gl: GL) {
    this.down = createProgram(gl, FROST_DOWN_FRAG, [
      "uSource",
      "uSourceSize",
      "uCell",
      "uTaps",
      "uGamma",
    ] as const);
    this.blur = createProgram(gl, FROST_BLUR_FRAG, ["uSource", "uAxis", "uTaps", "uWeights"] as const);
  }

  /**
   * The frost of `source` (a viewport of `width` × `height` CSS px), recomputed only when the
   * source changed since this slot last read it.
   */
  frost(slot: string, source: Target, width: number, height: number, sigma: number, gamma: number): Frost {
    const cell = frostCell(sigma);
    const columns = Math.max(1, Math.ceil(width / cell));
    const rows = Math.max(1, Math.ceil(height / cell));
    const id = `${slot}|${sigma}|${gamma}`;
    let entry = this.entries.get(id);
    if (entry && (entry.blurred.width !== columns || entry.blurred.height !== rows)) {
      deleteTarget(this.gl, entry.blurred);
      this.entries.delete(id);
      entry = undefined;
      // A resized viewport leaves scratch of the old size behind.
      for (const [size, scratch] of this.scratch) {
        const used = [...this.entries.values()].some(
          (e) => `${e.blurred.width}x${e.blurred.height}` === size,
        );
        if (used) continue;
        deleteTarget(this.gl, scratch.down);
        deleteTarget(this.gl, scratch.across);
        this.scratch.delete(size);
      }
    }
    if (!entry) {
      const blurred = createTarget(this.gl, columns, rows);
      const scaled = sigma / cell;
      const weights = new Float32Array(MAX_TAPS);
      for (let tap = 1; tap <= MAX_TAPS; tap += 1)
        weights[tap - 1] = Math.exp((-0.5 * tap * tap) / (scaled * scaled));
      entry = {
        blurred,
        frost: { texture: blurred.texture, uvScale: [1 / (cell * columns), 1 / (cell * rows)] },
        taps: Math.min(MAX_TAPS, Math.ceil((2.5 * sigma) / cell)),
        weights,
        cell,
        source: null,
        sourceVersion: -1,
      };
      this.entries.set(id, entry);
    }
    if (entry.source !== source || entry.sourceVersion !== source.version) {
      this.compute(entry, source, width, gamma);
      entry.source = source;
      entry.sourceVersion = source.version;
    }
    return entry.frost;
  }

  private compute(entry: FrostEntry, source: Target, width: number, gamma: number): void {
    const gl = this.gl;
    const { blurred } = entry;
    const size = `${blurred.width}x${blurred.height}`;
    let scratch = this.scratch.get(size);
    if (!scratch) {
      scratch = {
        down: createTarget(gl, blurred.width, blurred.height),
        across: createTarget(gl, blurred.width, blurred.height),
      };
      this.scratch.set(size, scratch);
    }
    gl.disable(gl.BLEND);
    gl.disable(gl.SCISSOR_TEST);
    gl.viewport(0, 0, blurred.width, blurred.height);
    gl.activeTexture(gl.TEXTURE0);

    const texelsPerCell = (entry.cell * source.width) / width;
    gl.useProgram(this.down.program);
    gl.bindFramebuffer(gl.FRAMEBUFFER, scratch.down.framebuffer);
    gl.bindTexture(gl.TEXTURE_2D, source.texture);
    gl.uniform1i(this.down.u.uSource, 0);
    gl.uniform2f(this.down.u.uSourceSize, source.width, source.height);
    gl.uniform1f(this.down.u.uCell, texelsPerCell);
    // Enough bilinear samples to touch every source texel of a cell, at most 8 × 8.
    gl.uniform1i(this.down.u.uTaps, Math.min(8, Math.max(1, Math.ceil(texelsPerCell / 2))));
    gl.uniform1f(this.down.u.uGamma, gamma);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.useProgram(this.blur.program);
    gl.uniform1i(this.blur.u.uSource, 0);
    gl.uniform1i(this.blur.u.uTaps, entry.taps);
    gl.uniform1fv(this.blur.u.uWeights, entry.weights);
    gl.bindFramebuffer(gl.FRAMEBUFFER, scratch.across.framebuffer);
    gl.bindTexture(gl.TEXTURE_2D, scratch.down.texture);
    gl.uniform2i(this.blur.u.uAxis, 1, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.bindFramebuffer(gl.FRAMEBUFFER, blurred.framebuffer);
    gl.bindTexture(gl.TEXTURE_2D, scratch.across.texture);
    gl.uniform2i(this.blur.u.uAxis, 0, 1);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}
