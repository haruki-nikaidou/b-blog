/**
 * GLSL for the glass renderer, condensed from @moerat/liquid-glass (render/shaders): one body,
 * an optional lifted lens above it, and flat pills under its labels.
 *
 * Coordinates: "local" is the surface's own CSS px (0, 0 at the border box's top left, y down),
 * where shapes live. Backdrop and frost are viewport-sized textures stored top row first, read
 * through `uv = local * xy + zw`. Output is premultiplied: opaque inside the glass; outside, the
 * shadow and hairline are black with the alpha that darkens what is behind them.
 */

/** One triangle covering the target. */
export const FULLSCREEN_VERT = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

/**
 * Frost, step 1: average the backdrop over one cell (a few CSS px) per texel, as color^gamma, so
 * the average leans to the lighter (gamma > 1) or darker (< 1) detail instead of turning muddy.
 */
export const FROST_DOWN_FRAG = `#version 300 es
precision highp float;
uniform sampler2D uSource;
uniform vec2 uSourceSize;
uniform float uCell;
uniform int uTaps;
uniform float uGamma;
out vec4 outColor;
void main() {
  vec2 origin = (gl_FragCoord.xy - 0.5) * uCell;
  vec3 sum = vec3(0.0);
  for (int y = 0; y < 8; y += 1) {
    if (y >= uTaps) break;
    for (int x = 0; x < 8; x += 1) {
      if (x >= uTaps) break;
      vec2 at = origin + (vec2(float(x), float(y)) + 0.5) / float(uTaps) * uCell;
      sum += pow(max(texture(uSource, at / uSourceSize).rgb, vec3(0.0)), vec3(uGamma));
    }
  }
  outColor = vec4(sum / float(uTaps * uTaps), 1.0);
}
`;

/** Frost, steps 2 and 3: one axis of a separable Gaussian over the cells. */
export const FROST_BLUR_FRAG = `#version 300 es
precision highp float;
precision highp int;
uniform sampler2D uSource;
uniform ivec2 uAxis;
uniform int uTaps;
uniform float uWeights[16];
out vec4 outColor;
void main() {
  ivec2 size = textureSize(uSource, 0);
  ivec2 at = ivec2(gl_FragCoord.xy);
  vec4 sum = texelFetch(uSource, at, 0);
  float total = 1.0;
  for (int tap = 1; tap <= 16; tap += 1) {
    if (tap > uTaps) break;
    float weight = uWeights[tap - 1];
    ivec2 ahead = clamp(at + uAxis * tap, ivec2(0), size - 1);
    ivec2 behind = clamp(at - uAxis * tap, ivec2(0), size - 1);
    sum += (texelFetch(uSource, ahead, 0) + texelFetch(uSource, behind, 0)) * weight;
    total += 2.0 * weight;
  }
  outColor = sum / total;
}
`;

/** Shapes: [0] the body, [1, uLensEnd) the lens if any, [uLensEnd, uPillEnd) the pills. */
export const MAX_SHAPES = 6;

/**
 * Continuous corners: a squircle at smoothing 0.8125. A corner of radius r keeps a circular arc
 * around its middle and eases into each edge over a transition reaching (1 + s) r along it. A
 * side too short for the full reach gives up smoothing on that side only, so a capsule's ends stay
 * half circles while its long sides still ease in.
 */
const CORNERS = `
const float SQUIRCLE = 0.8125;
const float HALF_PI = 1.5707963;
const float SQUIRCLE_PA = 0.932660263;
const float SQUIRCLE_INV_SPAN = 0.757316094;
const float SQUIRCLE_ROOT = 1.28847051;
const float SQUIRCLE_M1 = 1.38235843;
const float SQUIRCLE_K1 = -0.0616609565;
const float SQUIRCLE_K2 = 0.5811269;

// A transition of smoothing s at polar angle psi from the edge's axis: rho / r and its slope.
vec2 transition(float s, float psi) {
  bool squircle = abs(s - SQUIRCLE) < 1e-6;
  float pa = squircle ? SQUIRCLE_PA : HALF_PI - 0.7853982 * s;
  vec2 result = vec2(1.0, 0.0);
  if (s >= 1e-3 && psi > pa) {
    float invSpan, root, m1, k1, k2;
    if (squircle) {
      invSpan = SQUIRCLE_INV_SPAN;
      root = SQUIRCLE_ROOT;
      m1 = SQUIRCLE_M1;
      k1 = SQUIRCLE_K1;
      k2 = SQUIRCLE_K2;
    } else {
      float span = HALF_PI + atan(s) - pa;
      invSpan = 1.0 / span;
      root = sqrt(1.0 + s * s);
      m1 = s * root * span;
      float s2 = s * s;
      k1 = s2 * (-0.76417 + s * (0.00658 + s * (1.63745 - 0.77474 * s)));
      k2 = s2 * (0.29963 + s * (-0.15395 + s * (0.60184 + 0.57503 * s)));
    }
    float u = clamp((psi - pa) * invSpan, 0.0, 1.0);
    float u2 = u * u;
    float v = 1.0 - u;
    float rootMinus1 = root - 1.0;
    float hermite = 1.0 + u2 * ((3.0 - 2.0 * u) * rootMinus1 + (u - 1.0) * m1);
    float dHermite = u * (6.0 * v * rootMinus1 + (3.0 * u - 2.0) * m1);
    float bump = u2 * v * v;
    float dBump = 2.0 * u * v * v - 2.0 * u2 * v;
    float value = hermite + k1 * bump + k2 * bump * u;
    float slope = dHermite + k1 * dBump + k2 * (dBump * u + bump);
    result = vec2(value, slope * invSpan);
  }
  return result;
}

struct Corner {
  vec2 q;
  vec2 side;
  float r;
  float sTop;
  float sSide;
  float edge;
  float span;
  float quadrant;
};

Corner cornerOf(vec2 p, vec4 box, vec4 radii, vec4 splits) {
  vec2 rel = p - box.xy;
  vec2 h = box.zw;
  float splitY = rel.x < 0.0 ? splits.x : splits.y;
  bool top = rel.y < splitY;
  float splitX = top ? splits.z : splits.w;
  bool left = rel.x < splitX;
  float r = left ? (top ? radii.x : radii.w) : (top ? radii.y : radii.z);
  float shareY = top ? splitY + h.y : h.y - splitY;
  float shareX = left ? splitX + h.x : h.x - splitX;
  Corner c;
  c.r = min(r, min(shareX, shareY));
  float qr = rel.x < 0.0 ? (rel.y < 0.0 ? radii.x : radii.w) : (rel.y < 0.0 ? radii.y : radii.z);
  c.quadrant = min(qr, min(h.x, h.y));
  c.sTop = c.r > 1e-3 ? clamp(shareX / c.r - 1.0, 0.0, SQUIRCLE) : 0.0;
  c.sSide = c.r > 1e-3 ? clamp(shareY / c.r - 1.0, 0.0, SQUIRCLE) : 0.0;
  c.side = vec2(left ? -1.0 : 1.0, top ? -1.0 : 1.0);
  c.q = rel * c.side - (h - c.r);
  c.edge = max(c.q.x, c.q.y) - c.r;
  c.span = length(c.q);
  return c;
}

bool inCurve(Corner c) {
  return c.r > 1e-3 && c.span > 1e-4 && c.q.y >= -c.sSide * c.q.x && c.q.x >= -c.sTop * c.q.y;
}

bool circular(Corner c) {
  return c.sTop < 1e-3 && c.sSide < 1e-3;
}

vec2 curveAt(Corner c) {
  float phi = atan(c.q.y, c.q.x);
  bool useTop = phi > 0.7853982;
  vec2 shape = transition(useTop ? c.sTop : c.sSide, useTop ? phi : HALF_PI - phi);
  return vec2(c.r * shape.x, (useTop ? shape.y : -shape.y) / shape.x);
}

// Signed distance and outward normal: exact along the straight edges, first order in a corner.
float cornerDistance(Corner c, float bezel, out vec2 normal) {
  normal = vec2(0.0, -1.0);
  float d = c.edge;
  if (inCurve(c)) {
    vec2 u = c.q / c.span;
    if (circular(c)) {
      normal = u * c.side;
      d = max(c.span - c.r, c.edge);
    } else {
      vec2 curve = curveAt(c);
      float invStretch = inversesqrt(1.0 + curve.y * curve.y);
      normal = (u - curve.y * vec2(-u.y, u.x)) * invStretch * c.side;
      d = max((c.span - curve.x) * invStretch, c.edge);
    }
  } else if (max(c.q.x, c.q.y) > 0.0) {
    normal = (c.q.x > c.q.y ? vec2(1.0, 0.0) : vec2(0.0, 1.0)) * c.side;
  } else {
    // Lean towards every edge that is nearly as close, so the bend turns smoothly.
    vec2 w = exp((c.q - max(c.q.x, c.q.y)) / max(bezel * 0.35, 1.0));
    normal = normalize(w * c.side);
  }
  return d;
}

float coverage(float d) {
  return 1.0 - smoothstep(-0.8 * uPixel, 0.8 * uPixel, d);
}

// A thin stroke fading from the boundary towards positive d.
float rimCoverage(float d, float width) {
  float stroke = 0.0;
  if (d > -0.8 * uPixel && d < width + 0.8 * uPixel) {
    float inner = coverage(d - width * 0.173);
    float middle = coverage(d - width * 0.5);
    float outer = coverage(d - width * 0.827);
    stroke = max((7.0 * (inner + outer) + 16.0 * middle) / 30.0 - coverage(d), 0.0);
  }
  return stroke;
}
`;

const LIGHTING = `
const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);
const vec2 LIGHT_AXIS = vec2(0.0, -1.0);
const float BEVEL = 1.2;
const float SHADE_DEPTH = 18.0;
const float SHEEN_DEPTH = 6.0;
const float SHADE = 0.019;
const float HAIRLINE_WIDTH = 0.85;

vec3 sharpAt(vec2 local) {
  return textureLod(uBackdrop, local * uLocalToBackdrop.xy + uLocalToBackdrop.zw, 0.0).rgb;
}

// A faint shade inside the lit edge and the flanks, a sheen just inside the top and bottom, and
// two thin specular rims on the bevel.
vec3 finish(vec3 seen, vec2 n, float d) {
  if (d > -SHADE_DEPTH) {
    float within = max(-d, 0.0);
    float facing = dot(n, uLight);
    float alignment = abs(facing);
    float shine = alignment * alignment * alignment;
    float flank = 1.0 - alignment;
    float bump = smoothstep(0.0, 7.0, within) * (1.0 - smoothstep(7.0, SHADE_DEPTH, within));
    float flankBand = 1.0 - smoothstep(5.0, 17.0, within);
    seen *= 1.0 - (SHADE * max(facing, 0.0) * bump + SHADE * flank * flankBand);
    float bevel = rimCoverage(-d, 0.85 * BEVEL) / max(coverage(d), 1e-4);
    float gleam = uLighting.x * shine * bevel;
    float carried = 1.0 - clamp(within / SHEEN_DEPTH, 0.0, 1.0);
    float sheen = uLighting.y * shine * carried;
    seen += (1.0 - seen) * sheen;
    seen = min(seen + gleam, vec3(1.0));
  }
  return seen;
}

// Darken only the part of the pixel the outer hairline covers.
float hairline(vec2 p, vec2 n, float d) {
  float band = rimCoverage(d, HAIRLINE_WIDTH);
  float dark = 0.0;
  if (band > 0.0) {
    float flank = 1.0 - abs(dot(n, LIGHT_AXIS));
    float strength = uLighting.z * mix(uLighting.w, 1.0, flank);
    float luma = dot(sharpAt(p), LUMA);
    dark = band * min(strength / max(luma, 0.35), 0.9);
  }
  return dark;
}
`;

export const GLASS_FRAG = `#version 300 es
precision highp float;
precision highp int;

out vec4 outColor;

uniform vec4 uFragToLocal;
uniform vec4 uLocalToBackdrop;
uniform vec4 uLocalToFrost;
// local CSS px per output pixel, the width of the anti-aliasing ramp
uniform float uPixel;

uniform sampler2D uBackdrop;
uniform sampler2D uFrost;
uniform float uInvFrostGamma;

uniform sampler2D uLabels;
// 0: no labels in the glass; 2: labels, the selected one in uSelectionColor
uniform int uLabeled;
uniform vec4 uSelectionColor;
uniform vec4 uLabelMap;

const int MAX_SHAPES = ${MAX_SHAPES};
uniform int uLensEnd;
uniform int uPillEnd;
// centre, half size
uniform vec4 uBox[MAX_SHAPES];
// clockwise from the top left
uniform vec4 uRadii[MAX_SHAPES];
uniform vec4 uSplits[MAX_SHAPES];
// lift, magnify, alpha, unused
uniform vec4 uShape[MAX_SHAPES];
uniform float uShapeLight[MAX_SHAPES];

// 1 for dark glass; the rim's bend: depth (CSS px), pull as a share of the radius, falloff
uniform vec4 uOptics;
// unused, dim, shadow alpha
uniform vec3 uParams;
// face tone on luma: lift, gain, curve, saturation
uniform vec4 uFace;
// specular rims, sheen, hairline on the flanks, hairline kept at top and bottom
uniform vec4 uLighting;
uniform vec2 uLight;
// y offset, sigma, unused
uniform vec3 uShadow;
// colored glass, straight RGBA; alpha 0 for none
uniform vec4 uTint;
uniform float uOpacity;

struct Field {
  float d;
  vec2 n;
  vec2 c;
  vec2 h;
  float r;
  float alpha;
  float lift;
  float magnify;
  float light;
};

${CORNERS}

Corner shapeCorner(int i, vec2 p) {
  return cornerOf(p, uBox[i], uRadii[i], uSplits[i]);
}

float shapeDistanceOnly(int i, vec2 p) {
  Corner c = shapeCorner(i, p);
  float d = c.edge;
  if (inCurve(c)) {
    if (circular(c)) {
      d = max(c.span - c.r, c.edge);
    } else {
      vec2 curve = curveAt(c);
      d = max((c.span - curve.x) * inversesqrt(1.0 + curve.y * curve.y), c.edge);
    }
  }
  return d;
}

Field emptyField() {
  return Field(1e6, vec2(0.0, -1.0), vec2(0.0), vec2(1.0), 0.0, 0.0, 0.0, 1.0, 0.0);
}

Field shapeField(int i, vec2 p) {
  Corner c = shapeCorner(i, p);
  Field f;
  f.d = cornerDistance(c, uOptics.y, f.n);
  f.r = c.quadrant;
  f.c = uBox[i].xy;
  f.h = uBox[i].zw;
  f.lift = uShape[i].x;
  f.magnify = uShape[i].y;
  f.alpha = uShape[i].z;
  f.light = uShapeLight[i];
  return f;
}

float gaussianEdge(float x) {
  float a = abs(x) * 0.70710678;
  float t = 1.0 + a * (0.278393 + a * (0.230389 + a * (0.000972 + a * 0.078108)));
  float e = 1.0 - 1.0 / (t * t * t * t);
  return 0.5 * (1.0 + sign(x) * e);
}

${LIGHTING}

vec3 behindAt(vec2 local) {
  vec3 frost = textureLod(uFrost, local * uLocalToFrost.xy + uLocalToFrost.zw, 0.0).rgb;
  return pow(frost, vec3(uInvFrostGamma));
}

// A milky lift of the darks and a gain on luma, then saturation around the toned luma.
vec3 face(vec3 seen) {
  float l = dot(seen, LUMA);
  float tl = uFace.x + l * (uFace.y - uFace.z * l);
  // Recover subtle colors lost to frost, easing off on vivid pixels before channels clip.
  float chroma = max(max(seen.r, seen.g), seen.b) - min(min(seen.r, seen.g), seen.b);
  float saturation = uFace.w * (1.0 - 0.38 * smoothstep(0.12, 0.72, chroma));
  return clamp(vec3(tl) + (seen - vec3(l)) * saturation, 0.0, 1.0);
}

// How far the rim pulls a point inward, at within px inside an edge of corner radius radius.
float rimPull(float within, float radius) {
  float band = clamp(uOptics.y, 1.0, radius);
  float depth = clamp(within / band, 0.0, 1.0);
  return depth < 1.0 ? radius * uOptics.z * pow(1.0 - depth, uOptics.w) : 0.0;
}

bool selectionBar() {
  return uLabeled == 2;
}

// Keep fine strokes visible under a pressed selection bar.
float sharpShare(float light) {
  return selectionBar() ? 0.10 * light : 0.0;
}

float pressLight(float light) {
  return light * (uOptics.x > 0.5 ? (selectionBar() ? 0.14 : 0.18) : 0.3);
}

// Colored glass keeps some of the light and dark of what is behind it.
vec3 tinted(vec3 seen, vec4 tint) {
  float l = dot(seen, LUMA);
  return mix(seen, clamp(tint.rgb * (0.75 + 0.5 * l), 0.0, 1.0), tint.a);
}

vec3 toned(vec3 seen, vec2 at, float light) {
  float share = sharpShare(light);
  if (share > 1e-3) seen = mix(seen, sharpAt(at), share);
  seen = face(seen * (1.0 - uParams.y));
  if (uTint.a > 0.0) seen = tinted(seen, uTint);
  return seen + (1.0 - seen) * pressLight(light);
}

vec3 bodyColor(vec2 p, Field f) {
  float within = max(-f.d, 0.0);
  float radius = max(min(f.r, min(f.h.x, f.h.y)), 1.0);
  vec2 at = f.c + (p - f.c) / max(f.magnify, 1e-3) - f.n * rimPull(within, radius);
  return finish(toned(behindAt(at), at, f.light), f.n, f.d);
}

vec4 pillsAt(vec2 p, out float selected) {
  selected = 0.0;
  vec4 sum = vec4(0.0);
  bool dark = uOptics.x > 0.5;
  for (int i = uLensEnd; i < uPillEnd; i += 1) {
    float mask = coverage(shapeDistanceOnly(i, p));
    float c = mask * uShape[i].z;
    if (c <= 0.0) continue;
    // A hover pill, when present, precedes the selection; only the selection changes the ink.
    if (i == uPillEnd - 1) selected = mask;
    vec4 tint = dark ? vec4(1.0, 1.0, 1.0, 0.12) : vec4(0.0, 0.0, 0.0, 0.075);
    if (selectionBar() && dark) tint = vec4(0.0, 0.0, 0.0, 0.34);
    // On light glass the pill is a touch lighter at the top, like a lit groove.
    float lift = dark ? 1.0 : 1.0 + 0.17 * clamp(-(p.y - uBox[i].y) / max(uBox[i].w, 1.0), -1.0, 1.0);
    vec4 ink = vec4(clamp(tint.rgb * lift, 0.0, 1.0) * tint.a, tint.a) * c;
    sum = ink + sum * (1.0 - ink.a);
  }
  return sum;
}

vec3 labelOver(vec3 body, vec4 label, float selected) {
  if (uLabeled == 2) {
    vec3 ink = uSelectionColor.rgb;
    if (uOptics.x > 0.5) ink = min(vec3(1.0), ink + 0.62 * max(body - 0.06, vec3(0.0)));
    label.rgb = mix(label.rgb, ink * label.a, selected * uSelectionColor.a);
  }
  return label.rgb + body * (1.0 - label.a);
}

vec4 labelAt(vec2 p) {
  return textureLod(uLabels, p * uLabelMap.xy + uLabelMap.zw, 0.0);
}

// The body with its pills and labels, its hairline and its shadow.
vec4 groundAt(vec2 p, bool includeLabels, float spread) {
  vec3 body = vec3(0.0);
  float cover = 0.0;
  float dark = 0.0;
  vec2 outBox = abs(p - uBox[0].xy) - uBox[0].zw;
  // Deep inside the body, clear of corners, rim pull, shade and the AA ramp: the face alone.
  vec2 inBox = -outBox;
  float safeD = max(max(SHADE_DEPTH, uOptics.y), 0.8 * uPixel) + 0.0625;
  if (uShape[0].z >= 1.0 && min(inBox.x, inBox.y) > safeD) {
    float rMax = max(max(uRadii[0].x, uRadii[0].y), max(uRadii[0].z, uRadii[0].w));
    float reach = rMax * (1.0 + SQUIRCLE);
    if ((inBox.x > rMax && inBox.y > rMax) || inBox.x > reach || inBox.y > reach) {
      vec2 at = uBox[0].xy + (p - uBox[0].xy) / max(uShape[0].y, 1e-3);
      body = toned(behindAt(at), at, uShapeLight[0]);
      cover = 1.0;
    }
  }
  if (cover <= 0.0) {
    Field f = emptyField();
    // Beyond the hairline and the refracted footprint only the shadow remains.
    float reach = HAIRLINE_WIDTH + 2.0 * uPixel + spread + 0.0625;
    if (max(outBox.x, outBox.y) > reach) {
      f.alpha = uShape[0].z;
    } else {
      f = shapeField(0, p);
      float footprint = 0.8 * uPixel + spread;
      cover = (1.0 - smoothstep(-footprint, footprint, f.d)) * f.alpha;
      dark = hairline(p, f.n, f.d) * f.alpha * (uPixel / (uPixel + spread));
    }
    if (uParams.z > 0.0 && cover < 1.0) {
      float castDistance = shapeDistanceOnly(0, p - vec2(0.0, uShadow.x));
      float shade = 1.0 - gaussianEdge(castDistance / uShadow.y);
      dark += (1.0 - cover - dark) * uParams.z * shade * f.alpha;
    }
    if (cover > 0.0) body = bodyColor(p, f);
  }
  if (cover > 0.0) {
    float selected = 0.0;
    vec4 pill = pillsAt(p, selected);
    body = pill.rgb + body * (1.0 - pill.a);
    if (includeLabels && uLabeled > 0) body = labelOver(body, labelAt(p), selected);
  }
  return vec4(body * cover, cover + dark);
}

// Labels under the lens, integrated over overlapping wavelength bands along the refracted
// footprint so their strokes fringe at the rim.
vec3 lensLabels(vec3 body, vec2 at, vec2 spread) {
  vec3 center = labelOver(body, labelAt(at), 1.0);
  if (dot(spread, spread) < 0.01 * uPixel * uPixel) return center;
  vec2 stride = spread / 3.0;
  vec2 across = vec2(-spread.y, spread.x) * 0.19;
  vec3 lo = labelOver(body, labelAt(at - stride - across), 1.0);
  vec3 hi = labelOver(body, labelAt(at + stride + across), 1.0);
  vec3 amber = labelOver(body, labelAt(at - 2.0 * stride + across), 1.0);
  vec3 cyan = labelOver(body, labelAt(at + 2.0 * stride - across), 1.0);
  vec3 red = labelOver(body, labelAt(at - 3.0 * stride), 1.0);
  vec3 blue = labelOver(body, labelAt(at + 3.0 * stride), 1.0);
  vec3 energy = red * red * vec3(0.18, 0.0, 0.0) + amber * amber * vec3(0.36, 0.06, 0.0)
              + lo * lo * vec3(0.32, 0.25, 0.01) + center * center * vec3(0.13, 0.38, 0.09)
              + hi * hi * vec3(0.01, 0.25, 0.27) + cyan * cyan * vec3(0.0, 0.06, 0.39)
              + blue * blue * vec3(0.0, 0.0, 0.24);
  return sqrt(energy);
}

// The bar under a lifted lens: the lens magnifies what is under it and rolls the image over at
// its rim, with color fringes there.
vec4 composeWithLens(vec2 p) {
  Field f = emptyField();
  float cover = 0.0;
  float halfMin = 1.0;
  float fit = 0.25;
  float lift = 0.0;
  float shade = 0.0;

  bool skipResting = false;
  if (uShape[1].x <= 0.0) {
    vec2 outLens = abs(p - uBox[1].xy) - uBox[1].zw;
    skipResting = max(outLens.x, outLens.y) > HAIRLINE_WIDTH + 2.0 * uPixel + 0.0625;
  }
  if (!skipResting) {
    f = shapeField(1, p);
    cover = coverage(f.d) * f.alpha;
    halfMin = max(min(f.h.x, f.h.y), 1.0);
    // Lens numbers are tuned for a lens about 84 px tall and scale with it.
    fit = clamp(halfMin / 42.0, 0.25, 1.5);
    lift = clamp(f.lift, 0.0, 1.0);
  }

  // A lifted lens casts a soft ring of shadow just past its edge, and a hairline around it.
  if (lift > 0.0 && cover < 1.0) {
    float sigma = 9.0 * fit;
    float drop = shapeDistanceOnly(1, p - vec2(0.0, 10.0 * fit));
    float width = min(22.0 * fit, halfMin * 0.9);
    float ring = gaussianEdge((drop + width) / sigma) - gaussianEdge(drop / sigma);
    float strength = mix(0.08, 0.24, uOptics.x);
    shade = clamp(strength * lift * f.alpha * ring * (1.0 - cover), 0.0, 1.0);
    float line = min(1.35 * lift * hairline(p, f.n, f.d), 0.6);
    shade += line * f.alpha * (1.0 - shade);
  }

  float size = 2.0 * halfMin;
  vec2 at = p;
  vec2 image = p;
  float split = 0.0;
  float barEdge = 0.0;
  vec2 labelSpread = vec2(0.0);
  vec2 splitAxis = f.n;
  int taps = 0;
  if (cover > 0.0) {
    float within = max(-f.d, 0.0);
    vec2 bodyShift = -f.n * rimPull(within, max(min(f.r, halfMin), 1.0));
    // The image rolls over at the curved ends; the flat top and bottom bend less so the text
    // isn't reflected twice.
    float turn = smoothstep(0.0, 0.65, abs(f.n.x));
    float band = mix(0.19, 0.27, turn);
    float shoulder = max(1.0 - within / (size * band), 0.0);
    float roll = shoulder * shoulder;
    // The outermost rays curve back towards the optical centre.
    vec2 radial = (p - f.c) / max(length(p - f.c), 1.0);
    vec2 ray = mix(f.n, radial, 0.54 * roll);
    vec2 lensShift = -ray * size * mix(0.061, 0.134, turn) * roll;
    // Fan out along the arc as well as across it.
    vec2 tangent = vec2(f.n.y, -f.n.x);
    vec2 axis = tangent * (1.0 - 2.0 * smoothstep(0.1, 0.68, abs(f.n.y))) + 0.55 * f.n;
    float fan = mix(0.022, 0.044, turn) * shoulder * (0.25 + 0.75 * shoulder);
    labelSpread = axis * (size * fan * lift);
    barEdge = 1.0 - smoothstep(0.0, 0.235 * size, within);
    splitAxis = mix(f.n, tangent + f.n * dot(f.n, uLight), lift);
    float dispersion = size * barEdge * (0.004 + mix(0.022, 0.032, uOptics.x) * turn);
    split = dispersion * lift;
    image = f.c + (p - f.c) / max(f.magnify, 1e-3);
    at = image + mix(bodyShift, lensShift, lift);
    taps = abs(split) > 0.10 * uPixel ? 3 : 1;
  }

  // At the shoulder the background passes around the lens while the nearer label curls inward.
  vec2 groundPos = at;
  float groundSpread = 0.0;
  if (taps > 0) {
    float bend = barEdge * (0.055 - 0.061 * barEdge);
    groundPos = mix(at, mix(image, p, barEdge) + f.n * (bend * size), lift);
    groundSpread = barEdge * size * 0.039 * lift;
  }
  vec4 under = vec4(0.0);
  vec3 seen = vec3(0.0);
  int firstStep = cover < 1.0 ? -1 : 0;
  for (int ch = firstStep; ch < taps; ch += 1) {
    float fringe = taps == 3 ? float(ch - 1) * split : 0.0;
    vec2 base = ch < 0 ? p : groundPos + splitAxis * fringe;
    vec4 ground = groundAt(base, ch < 0, ch < 0 ? 0.0 : groundSpread);
    if (ch < 0) {
      under = ground;
    } else {
      vec3 g = ground.rgb;
      if (ground.a < 1.0) g += sharpAt(base) * (1.0 - ground.a);
      if (taps == 1) {
        seen = g;
      } else {
        // Overlap the three rays so a bright detail can't break into separate RGB pixels.
        vec3 weight = ch == 0 ? vec3(0.64, 0.18, 0.04)
                    : ch == 1 ? vec3(0.32, 0.64, 0.32) : vec3(0.04, 0.18, 0.64);
        seen += g * weight;
      }
    }
  }

  vec4 result = vec4(under.rgb * (1.0 - shade), under.a + shade * (1.0 - under.a));
  if (cover <= 0.0) return result;

  if (uLabeled > 0) seen = lensLabels(seen, at, labelSpread);
  bool dark = uOptics.x > 0.5;
  seen += (1.0 - seen) * f.light * (dark ? 0.18 : 0.3);
  seen = finish(seen, f.n, f.d);
  // Shade the curved shoulder, leaving the flat centre and its labels clear.
  float rim = rimCoverage(-f.d, uPixel * 0.9) / max(coverage(f.d), 1e-4);
  seen *= 1.0 - barEdge * lift * mix(0.05, 0.075, uOptics.x);
  float shown = smoothstep(0.0, 0.35, lift);
  float catchLight = 0.55 + 0.45 * abs(dot(f.n, uLight));
  float glint = clamp(rim * catchLight * shown, 0.0, 1.0);
  seen += (1.0 - seen) * glint * (dark ? 0.22 : 0.45);
  float inner = rimCoverage(-f.d - uPixel, uPixel * 0.9) / max(coverage(f.d), 1e-4);
  seen *= 1.0 - inner * shown * (dark ? 0.23 : 0.15);
  return vec4(seen * cover, cover) + result * (1.0 - cover);
}

void main() {
  vec2 p = gl_FragCoord.xy * uFragToLocal.xy + uFragToLocal.zw;
  vec4 color = uLensEnd > 1 ? composeWithLens(p) : groundAt(p, true, 0.0);
  outColor = color * uOpacity;
}
`;
