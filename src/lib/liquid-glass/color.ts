const parsed = new Map<string, readonly [number, number, number, number]>();
let probe: CanvasRenderingContext2D | null = null;

/** Any CSS color as straight RGBA in 0..1, through a 1 × 1 canvas. */
export function parseColor(color: string): readonly [number, number, number, number] {
  const known = parsed.get(color);
  if (known) return known;
  probe ??= document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  if (!probe) return [0, 0, 0, 1];
  probe.clearRect(0, 0, 1, 1);
  probe.fillStyle = "#000";
  probe.fillStyle = color;
  probe.fillRect(0, 0, 1, 1);
  const [r = 0, g = 0, b = 0, a = 0] = probe.getImageData(0, 0, 1, 1).data;
  const rgba = [r / 255, g / 255, b / 255, a / 255] as const;
  parsed.set(color, rgba);
  return rgba;
}
