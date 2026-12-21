/**
 * Tab labels painted into a canvas for the glass to draw, so the lens can magnify and fringe
 * them. The DOM text stays in place (transparent) for selection, find-in-page and screen readers.
 */

import { parseColor } from "./color";
import type { GlassLabels } from "./renderer";

interface Run {
  readonly text: string;
  readonly font: string;
  readonly letterSpacing: string;
  readonly wordSpacing: string;
  readonly x: number;
  readonly y: number;
  readonly height: number;
}

/** The rendered text runs of `tabs`, in the bar's local CSS px. */
function runsOf(tabs: readonly HTMLElement[], bar: DOMRect): Run[] {
  const runs: Run[] = [];
  const range = document.createRange();
  for (const tab of tabs) {
    const walker = document.createTreeWalker(tab, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = (node.textContent ?? "").replace(/\s+/g, " ").trim();
      const parent = node.parentElement;
      if (!text || !parent) continue;
      range.selectNodeContents(node);
      const rect = range.getClientRects()[0];
      if (!rect || rect.width === 0) continue;
      const style = getComputedStyle(parent);
      runs.push({
        text,
        font: `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`,
        letterSpacing: style.letterSpacing,
        wordSpacing: style.wordSpacing,
        x: rect.left - bar.left,
        y: rect.top - bar.top,
        height: rect.height,
      });
    }
  }
  return runs;
}

export class TabLabels implements GlassLabels {
  readonly canvas = document.createElement("canvas");
  version = 0;
  selection: readonly [number, number, number, number] = [0, 0, 0, 1];
  private signature = "";

  /** Repaint when the text, its layout, fonts or colors changed. */
  update(
    bar: HTMLElement,
    tabs: readonly HTMLElement[],
    rect: DOMRect,
    scale: number,
    fontEpoch: number,
  ): void {
    const style = getComputedStyle(bar);
    const color = style.color;
    this.selection = parseColor(style.getPropertyValue("--lg-tab-selected").trim() || color);
    const runs = runsOf(tabs, rect);
    const signature = JSON.stringify([runs, color, rect.width, rect.height, scale, fontEpoch]);
    if (signature === this.signature) return;
    this.signature = signature;
    const width = Math.max(1, Math.round(rect.width * scale));
    const height = Math.max(1, Math.round(rect.height * scale));
    this.canvas.width = width;
    this.canvas.height = height;
    const context = this.canvas.getContext("2d");
    if (!context) return;
    context.setTransform(width / rect.width, 0, 0, height / rect.height, 0, 0);
    context.fillStyle = color;
    context.textBaseline = "alphabetic";
    for (const run of runs) {
      context.font = run.font;
      if ("letterSpacing" in context) {
        context.letterSpacing = run.letterSpacing === "normal" ? "0px" : run.letterSpacing;
        context.wordSpacing = run.wordSpacing === "normal" ? "0px" : run.wordSpacing;
      }
      const metrics = context.measureText(run.text);
      const ascent = metrics.fontBoundingBoxAscent ?? metrics.actualBoundingBoxAscent;
      const descent = metrics.fontBoundingBoxDescent ?? metrics.actualBoundingBoxDescent;
      // The run's box is the font's content area: centre the ascent and descent in it.
      context.fillText(run.text, run.x, run.y + (run.height - ascent - descent) / 2 + ascent);
    }
    this.version += 1;
  }
}
