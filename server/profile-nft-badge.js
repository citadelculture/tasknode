import sharp from "sharp";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { PROFILE_NFT_BADGE } from "../shared/profile-nft-art.js";

// The image model draws the member: a pixel-art head and shoulders on a transparent
// background. That drawing is kept as drawn. This step adds what must be the same
// for everyone and exact: a flat disc in the member's first color behind the head,
// and a ring of twelve ticks, lit up to the rank, in the second. It refuses only a
// render with no cut-out figure at all.

const { grid: GRID, scale: SCALE, colors: COLORS, greys: GREYS, skin: SKIN, discs: DISCS, frame: FRAME, dim: DIM, fit: FIT, minLight: MIN_LIGHT } = PROFILE_NFT_BADGE;
const fail = (code) => { throw Object.assign(new Error(code), { code }); };
const rgb = (hex) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
const luma = ([r, g, b]) => 0.299 * r + 0.587 * g + 0.114 * b;
const GREY = GREYS.map(rgb), FLESH = SKIN.map(rgb), BLACK = GREY[0];
const nearestByLuma = (ramp, value) => ramp.reduce((best, color) => (Math.abs(luma(color) - value) < Math.abs(luma(best) - value) ? color : best));

// Each source pixel is sorted by MATERIAL, not by nearest color: the member's
// light, skin, or steel. Steel may only become a grey and skin only a skin
// tone, so a shadow on a cheek never turns to steel and no stray hue survives.
function classifier(second, accent) {
  // The light is found by hue, saturation and brightness, so a teal-green or a slightly off white still counts,
  // while bluish steel and warm skin (both weakly saturated, or in the wrong hue band) do not.
  const hsv = (r, g, b) => {
    const max = Math.max(r, g, b), min = Math.min(r, g, b), spread = max - min;
    let hue = 0;
    if (spread) hue = max === r ? ((g - b) / spread + 6) % 6 : max === g ? (b - r) / spread + 2 : (r - g) / spread + 4;
    return [hue * 60, max ? spread / max : 0, max / 255];
  };
  const band = { red: (h) => h <= 14 || h >= 340, green: (h) => h >= 85 && h <= 175, blue: (h) => h >= 195 && h <= 262 }[second];
  const light = second === "white" ? (r, g, b) => { const [, s2, v] = hsv(r, g, b); return v >= 0.9 && s2 <= 0.12; }
    : second === "black" ? () => false
      : (r, g, b) => { const [h, s2, v] = hsv(r, g, b); return band(h) && s2 >= 0.6 && v >= 0.45; };
  return (r, g, b) => {
    if (light(r, g, b)) return accent;
    const value = luma([r, g, b]);
    if (value > 38 && r > g && g >= b && r - b > 28 && r - b < 150 && g - b > 6) return nearestByLuma(FLESH, value);
    // With a white light, the brightest grey is held back so the light stays the brightest thing on the figure.
    return nearestByLuma(second === "white" ? GREY.slice(0, -1) : GREY, value);
  };
}

export function profileNftBadgePalette(artSpec) {
  const [first, second] = artSpec.colors;
  const accent = rgb(COLORS[second]);
  return { disc: rgb(DISCS[first] || COLORS[first]), rim: first === "black" ? GREY[3] : null, accent, second, figure: [...GREY, ...FLESH, accent] };
}

// Returns a GRID x GRID array of palette colors (null for background). Each cell
// takes the most common material color among its source pixels, not their average.
async function reduceProfileNftFigure({ data, width, height, channels }, palette) {
  const classify = classifier(palette.second, palette.accent), cells = new Array(GRID * GRID).fill(null), mid = GRID / 2;
  let sampled = 0;
  if (channels < 4) return { cells, coverage: 1, filled: 1 };
  for (let cy = 0; cy < GRID; cy++) for (let cx = 0; cx < GRID; cx++) {
    if (cx === 0 && cy % 4 === 0) await yieldToEventLoop();
    // The figure is drawn a little smaller than rendered, standing on the bottom edge, so the disc shows around the head.
    const sx0 = ((cx - mid) / FIT + mid) / GRID * width, sx1 = ((cx + 1 - mid) / FIT + mid) / GRID * width;
    const sy0 = ((cy - GRID) / FIT + GRID) / GRID * height, sy1 = ((cy + 1 - GRID) / FIT + GRID) / GRID * height;
    if (sx0 < 0 || sy0 < 0 || sx1 > width || sy1 > height) continue;
    sampled++;
    const votes = new Map(); let opaque = 0, total = 0;
    for (let y = Math.floor(sy0); y < Math.floor(sy1); y++) for (let x = Math.floor(sx0); x < Math.floor(sx1); x++) {
      const at = (y * width + x) * channels; total++;
      if (data[at + 3] < 128) continue;
      opaque++;
      const color = classify(data[at], data[at + 1], data[at + 2]);
      votes.set(color, (votes.get(color) || 0) + 1);
    }
    if (!total || opaque * 2 < total) continue;
    let best = null, most = 0;
    for (const [color, count] of votes) {
      // The light is small by design: it wins a cell with a quarter of the votes.
      const weight = color === palette.accent ? count * 3 : count;
      if (weight > most) { most = weight; best = color; }
    }
    cells[cy * GRID + cx] = best;
  }
  const drawn = cells.filter(Boolean).length;
  // coverage: share of the badge the figure takes. filled: share of the render that was opaque.
  return { cells, coverage: drawn / (GRID * GRID), filled: sampled ? drawn / sampled : 1 };
}


function frameCell(cx, cy, palette, rank) {
  const mid = (GRID - 1) / 2, dx = cx - mid, dy = cy - mid, radius = Math.hypot(dx, dy), outer = GRID / 2;
  if (radius > outer) return rgb(FRAME);
  if (radius > outer - 3) {
    // Twelve ticks, clockwise from the top, with a gap between them.
    const turn = (Math.atan2(dx, -dy) / (2 * Math.PI) + 1) % 1, slot = Math.floor(turn * 12), within = turn * 12 - slot;
    // Black cannot glow, so a black second color inverts the ring: a pale band with wide pale gaps, whose ticks up to the rank
    // are black and the rest mid grey. The band stays as visible at the top rank as at the bottom.
    if (palette.second === "black") return within < 0.22 || within > 0.78 ? GREY[6] : slot < rank ? BLACK : GREY[4];
    if (within < 0.1 || within > 0.9) return rgb(FRAME);
    if (slot >= rank) return rgb(DIM);
    return palette.accent;
  }
  if (radius > outer - 4) return rgb(FRAME);
  if (palette.rim && radius > outer - 5) return palette.rim;
  return palette.disc;
}

// libvips may expose an animated PNG as a single page. Check its container before decoding.
function isSinglePng(bytes) {
  if (!bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return false;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    offset += length + 12;
    if (type === "acTL" || offset > bytes.length) return false;
    if (type === "IEND") return length === 0 && offset === bytes.length;
  }
  return false;
}

export async function composeProfileNftBadge({ imageBytes, artSpec } = {}) {
  if (!imageBytes?.length) fail("profile_nft_badge_image_missing");
  if (!artSpec || !Array.isArray(artSpec.colors) || !COLORS[artSpec.colors[0]] || !COLORS[artSpec.colors[1]] || !Number.isInteger(artSpec.creature_level)) fail("profile_nft_badge_spec_invalid");
  if (imageBytes.length > 16 * 1024 * 1024 || !isSinglePng(imageBytes)) fail("profile_nft_badge_cutout_failed");
  const source = sharp(imageBytes, { animated: false, failOn: "warning", limitInputPixels: 2048 * 2048 });
  let raw;
  const size = GRID * SCALE, drawn = Math.round(size * FIT);
  try {
    const meta = await source.metadata();
    if (meta.format !== "png" || (meta.pages || 1) !== 1 || meta.width > 2048 || meta.height > 2048 || !meta.hasAlpha) fail("profile_nft_badge_cutout_failed");
    raw = await source.rotate().toColourspace("srgb").ensureAlpha().resize(drawn, drawn, { kernel: "nearest" }).raw().toBuffer({ resolveWithObject: true });
  } catch {
    fail("profile_nft_badge_cutout_failed");
  }
  const palette = profileNftBadgePalette(artSpec);
  // The grid reduction is used only to measure the drawing: is there a cut-out figure, and does it carry the member's light.
  const { cells, coverage, filled } = await reduceProfileNftFigure({ data: raw.data, width: raw.info.width, height: raw.info.height, channels: raw.info.channels }, palette);
  // No transparent background came back, or almost nothing was drawn: do not mint it.
  if (raw.info.channels < 4 || coverage < 0.1 || filled > 0.9) fail("profile_nft_badge_cutout_failed");
  const light = palette.second === "black" ? 0 : cells.reduce((n, color) => n + (color === palette.accent ? 1 : 0), 0);
  // A drawing without the member's light is still a portrait: it is kept, and the ring carries the second color.
  if (palette.second !== "black" && light < MIN_LIGHT) console.info("profile_nft_badge_light_missing", { light });
  // The frame is drawn here on the coarse grid: disc in the first color, ring of rank ticks in the second.
  const frame = Buffer.alloc(GRID * GRID * 3);
  for (let cy = 0; cy < GRID; cy++) for (let cx = 0; cx < GRID; cx++) frame.set(frameCell(cx, cy, palette, artSpec.creature_level), (cy * GRID + cx) * 3);
  // The model's own drawing is kept as drawn. Only its soft edge is hardened, and it is clipped to the disc so it never covers the ring.
  const inner = (GRID / 2 - 4) * SCALE;
  const figure = raw.data;
  for (let y = 0; y < drawn; y++) for (let x = 0; x < drawn; x++) {
    if (x === 0 && y % 32 === 0) await yieldToEventLoop();
    const at = (y * drawn + x) * 4, fx = x + (size - drawn) / 2, fy = y + (size - drawn);
    figure[at + 3] = figure[at + 3] >= 128 && Math.hypot(fx - size / 2, fy - size / 2) <= inner ? 255 : 0;
  }
  const bytes = await sharp(frame, { raw: { width: GRID, height: GRID, channels: 3 } }).resize(size, size, { kernel: "nearest" })
    .composite([{ input: figure, raw: { width: drawn, height: drawn, channels: 4 }, left: Math.round((size - drawn) / 2), top: size - drawn }])
    .png({ compressionLevel: 9 }).toBuffer();
  return { bytes, coverage, light, grid: GRID };
}
