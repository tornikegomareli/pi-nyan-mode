import { allocateImageId, deleteKittyImage, getCapabilities, renderImage } from "@earendil-works/pi-tui";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

type Rgba = [number, number, number, number];
type XpmImage = { width: number; height: number; pixels: Buffer };

type TerminalLike = { columns: number; rows: number; write(data: string): void };
type TuiLike = {
  terminal: TerminalLike;
  previousLines?: string[];
  previousViewportTop?: number;
};

export interface NyanRunwayState {
  imageId?: number;
  cache?: Map<string, string>;
}

export interface RenderNyanRunwayOptions {
  /** Context usage percentage, 0-100. Undefined renders the cat at the start. */
  percent?: number | null;
  /** Reserved terminal-cell width for the whole runway. */
  cells: number;
  /** One-based terminal column where the runway starts, for in-line footer composition. */
  startColumn?: number;
  /** Optional persistent state. Use one state object per statusline. */
  state?: NyanRunwayState;
  /** Override the asset directory that contains nyan assets. */
  assetDir?: string;
  /** Minimum runway cells before rendering. Defaults to 8. */
  minimumCells?: number;
}

export interface NyanRunwayLayout {
  /** Reserved terminal-cell width for the whole runway. */
  cells: number;
  /** One-based terminal column where the runway starts. */
  startColumn: number;
  /** Context usage percentage, 0-100. Undefined targets the start. */
  percent?: number | null;
}

export interface NyanRunwayPainterOptions {
  /** Override the asset directory that contains nyan assets. */
  assetDir?: string;
  /** Minimum runway cells before rendering. Defaults to 8. */
  minimumCells?: number;
  /** Frame interval for bitmap animation. Defaults to 100ms. */
  frameIntervalMs?: number;
  /** How close to target progress before snapping. Defaults to 0.001. */
  progressSnap?: number;
  /** Fraction of remaining distance to move each frame. Defaults to 0.28. */
  progressEase?: number;
}

export interface NyanRunwayPainter {
  /** Update the target runway geometry/position. Call this from footer render(). */
  setTarget(layout: NyanRunwayLayout): void;
  /** Delete the visible Kitty image and stop animating. */
  clear(): void;
  /** Clear and permanently stop this painter. */
  dispose(): void;
  /** Short diagnostic string for /nyan debug. */
  debugInfo(): string;
}

export interface NyanDebugInfo {
  supported: boolean;
  imageProtocol: string | null;
  assetDir: string;
  assetsAvailable: boolean;
}

const DEFAULT_ASSET_DIR = join(__dirname, "..", "assets", "nyan-mode", "img");
const DEFAULT_STATE: NyanRunwayState = {};
const DEFAULT_ANIMATION_INTERVAL_MS = 100;
const DEFAULT_PROGRESS_SNAP = 0.001;
const DEFAULT_PROGRESS_EASE = 0.28;
const xpmCache = new Map<string, XpmImage>();

/** Create the animated bitmap Nyan painter for a Pi footer/statusline. */
export function createNyanRunwayPainter(tui: TuiLike, options: NyanRunwayPainterOptions = {}): NyanRunwayPainter {
  return new KittyNyanRunwayPainter(tui, options);
}

/** Render reserved cells and schedule animated Nyan painting over them. */
export function renderAnimatedNyanRunway(painter: NyanRunwayPainter, options: RenderNyanRunwayOptions): string | undefined {
  const cells = Math.floor(options.cells);
  const minimumCells = options.minimumCells ?? 8;
  if (getCapabilities().images !== "kitty" || cells < minimumCells || options.startColumn === undefined) {
    painter.clear();
    return undefined;
  }

  painter.setTarget({ cells, startColumn: options.startColumn, percent: options.percent });
  return " ".repeat(cells);
}

/** Legacy static renderer. Prefer createNyanRunwayPainter() for smooth animation. */
export function renderNyanRunway(options: RenderNyanRunwayOptions): string | undefined {
  if (getCapabilities().images !== "kitty") return undefined;

  const cells = Math.floor(options.cells);
  const minimumCells = options.minimumCells ?? 8;
  if (cells < minimumCells) return undefined;

  const state = options.state ?? DEFAULT_STATE;
  const assetDir = options.assetDir ?? DEFAULT_ASSET_DIR;
  const progress = normalizeProgress(options.percent);
  const base64 = getCachedNyanPng(state.cache ?? (state.cache = new Map()), assetDir, cells, progress, 0);
  if (!base64) return undefined;

  if (state.imageId === undefined) state.imageId = allocateImageId();
  const result = renderImage(base64, { widthPx: cells * 8, heightPx: 15 }, {
    maxWidthCells: cells,
    imageId: state.imageId,
    moveCursor: false,
  });

  if (!result || result.rows !== 1) return undefined;
  if (result.imageId) state.imageId = result.imageId;

  if (options.startColumn === undefined) return result.sequence + " ".repeat(cells);
  return " ".repeat(cells) + `\x1b[${options.startColumn}G` + result.sequence + `\x1b[${options.startColumn + cells}G`;
}

/** True when the current terminal can render bitmap Nyan in a one-line statusline. */
export function supportsNyanRunway(): boolean {
  return getCapabilities().images === "kitty";
}

/** Small diagnostic payload for /nyan debug commands. */
export function getNyanDebugInfo(assetDir = DEFAULT_ASSET_DIR): NyanDebugInfo {
  const protocol = getCapabilities().images;
  return {
    supported: protocol === "kitty",
    imageProtocol: protocol,
    assetDir,
    assetsAvailable: assetsAvailable(assetDir),
  };
}

export function getDefaultNyanAssetDir(): string {
  return DEFAULT_ASSET_DIR;
}

class KittyNyanRunwayPainter implements NyanRunwayPainter {
  private readonly imageId = allocateImageId();
  private readonly cache = new Map<string, string>();
  private readonly assetDir: string;
  private readonly minimumCells: number;
  private readonly frameIntervalMs: number;
  private readonly progressSnap: number;
  private readonly progressEase: number;
  private layout: NyanRunwayLayout | undefined;
  private currentProgress: number | undefined;
  private targetProgress = 0;
  private frame = 1;
  private imageVisible = false;
  private lastGeometry: string | undefined;
  private animationTimer: ReturnType<typeof setInterval> | undefined;
  private paintTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(private readonly tui: TuiLike, options: NyanRunwayPainterOptions) {
    this.assetDir = options.assetDir ?? DEFAULT_ASSET_DIR;
    this.minimumCells = options.minimumCells ?? 8;
    this.frameIntervalMs = options.frameIntervalMs ?? DEFAULT_ANIMATION_INTERVAL_MS;
    this.progressSnap = options.progressSnap ?? DEFAULT_PROGRESS_SNAP;
    this.progressEase = options.progressEase ?? DEFAULT_PROGRESS_EASE;
  }

  setTarget(layout: NyanRunwayLayout): void {
    if (this.disposed) return;
    if (getCapabilities().images !== "kitty") {
      this.clear();
      return;
    }

    const cells = Math.max(this.minimumCells, Math.floor(layout.cells));
    this.layout = { ...layout, cells };
    this.targetProgress = normalizeProgress(layout.percent);
    if (this.currentProgress === undefined) this.currentProgress = this.targetProgress;
    this.ensureAnimation();
    this.schedulePaintAfterRender();
  }

  clear(): void {
    if (this.paintTimer) {
      clearTimeout(this.paintTimer);
      this.paintTimer = undefined;
    }
    this.stopAnimation();
    this.layout = undefined;
    this.currentProgress = undefined;
    this.lastGeometry = undefined;

    if (this.imageVisible) {
      this.tui.terminal.write(`\x1b[?2026h${deleteKittyImage(this.imageId)}\x1b[?2026l`);
      this.imageVisible = false;
    }
  }

  dispose(): void {
    this.clear();
    this.disposed = true;
  }

  debugInfo(): string {
    if (!this.layout) return this.imageVisible ? "visible-without-layout" : "idle";
    return `cells=${this.layout.cells} col=${this.layout.startColumn} target=${Math.round(this.targetProgress * 100)}%`;
  }

  private ensureAnimation(): void {
    if (this.animationTimer) return;
    this.animationTimer = setInterval(() => this.tick(), this.frameIntervalMs);
  }

  private stopAnimation(): void {
    if (!this.animationTimer) return;
    clearInterval(this.animationTimer);
    this.animationTimer = undefined;
  }

  private schedulePaintAfterRender(): void {
    if (this.paintTimer) return;
    this.paintTimer = setTimeout(() => {
      this.paintTimer = undefined;
      this.paint();
    }, 0);
  }

  private tick(): void {
    if (!this.layout || this.disposed) return;
    this.frame = this.frame >= 6 ? 1 : this.frame + 1;
    this.advanceProgress();
    this.paint();
  }

  private advanceProgress(): void {
    const current = this.currentProgress ?? this.targetProgress;
    const delta = this.targetProgress - current;
    this.currentProgress = Math.abs(delta) <= this.progressSnap ? this.targetProgress : current + delta * this.progressEase;
  }

  private paint(): void {
    if (!this.layout || this.disposed || getCapabilities().images !== "kitty") return;

    const row = this.footerScreenRow();
    if (row === undefined) return;

    const progress = this.currentProgress ?? this.targetProgress;
    const base64 = getCachedNyanPng(this.cache, this.assetDir, this.layout.cells, progress, this.frame);
    if (!base64) return;

    const result = renderImage(base64, { widthPx: this.layout.cells * 8, heightPx: 15 }, {
      maxWidthCells: this.layout.cells,
      imageId: this.imageId,
      moveCursor: false,
    });
    if (!result || result.rows !== 1) return;

    const geometry = `${row}:${this.layout.startColumn}:${this.layout.cells}`;
    const buffer = [
      "\x1b[?2026h",
      "\x1b7",
      this.imageVisible ? deleteKittyImage(this.imageId) : "",
      `\x1b[${row};${this.layout.startColumn}H`,
      result.sequence,
      "\x1b8",
      "\x1b[?2026l",
    ].join("");

    this.tui.terminal.write(buffer);
    this.imageVisible = true;
    this.lastGeometry = geometry;
  }

  private footerScreenRow(): number | undefined {
    const previousLines = Array.isArray(this.tui.previousLines) ? this.tui.previousLines : undefined;
    const logicalRow = previousLines ? previousLines.length - 1 : undefined;
    if (logicalRow === undefined || logicalRow < 0) return undefined;

    const viewportTop = typeof this.tui.previousViewportTop === "number" ? this.tui.previousViewportTop : 0;
    const screenRow = logicalRow - viewportTop + 1;
    if (screenRow < 1 || screenRow > this.tui.terminal.rows) return undefined;
    return screenRow;
  }
}

function normalizeProgress(percent: number | null | undefined): number {
  if (percent === undefined || percent === null || Number.isNaN(percent)) return 0;
  return Math.min(1, Math.max(0, percent / 100));
}

function assetsAvailable(assetDir: string): boolean {
  return [
    "rainbow.xpm",
    "outerspace.xpm",
    "nyan.xpm",
    "nyan-frame-1.xpm",
    "nyan-frame-2.xpm",
    "nyan-frame-3.xpm",
    "nyan-frame-4.xpm",
    "nyan-frame-5.xpm",
    "nyan-frame-6.xpm",
  ].every((name) => existsSync(join(assetDir, name)));
}

function getCachedNyanPng(cache: Map<string, string>, assetDir: string, widthCells: number, progress: number, frame: number) {
  const cells = Math.max(8, Math.floor(widthCells));
  const pixelBucket = Math.round(Math.min(1, Math.max(0, progress)) * cells * 8);
  const cacheKey = `${assetDir}:${cells}:${pixelBucket}:${frame}`;

  let base64 = cache.get(cacheKey);
  if (!base64) {
    base64 = makeNyanPng(assetDir, cells, pixelBucket / (cells * 8), frame);
    if (!base64) return undefined;
    if (cache.size > 240) {
      const first = cache.keys().next().value;
      if (first) cache.delete(first);
    }
    cache.set(cacheKey, base64);
  }
  return base64;
}

function makeNyanPng(assetDir: string, widthCells: number, progress: number, frame: number) {
  const rainbow = loadXpm(assetDir, "rainbow.xpm");
  const outerspace = loadXpm(assetDir, "outerspace.xpm");
  const frameNumber = frame > 0 ? ((frame - 1) % 6) + 1 : 0;
  const cat = loadXpm(assetDir, frameNumber > 0 ? `nyan-frame-${frameNumber}.xpm` : "nyan.xpm") ?? loadXpm(assetDir, "nyan.xpm");
  if (!rainbow || !outerspace || !cat) return undefined;

  const width = Math.max(cat.width, Math.floor(widthCells) * rainbow.width);
  const height = Math.max(rainbow.height, cat.height, outerspace.height);
  const pixels = Buffer.alloc(width * height * 4, 0);
  const catX = Math.round(Math.max(0, width - cat.width) * Math.min(1, Math.max(0, progress)));

  for (let x = 0; x < width; x += outerspace.width) {
    blit(pixels, width, height, outerspace, x, 0);
  }
  for (let x = 0; x < catX; x += rainbow.width) {
    blitUntilX(pixels, width, height, rainbow, x, 0, catX);
  }
  blit(pixels, width, height, cat, catX, 0);

  return encodePngRgba(width, height, pixels);
}

function loadXpm(assetDir: string, name: string) {
  const cacheKey = `${assetDir}/${name}`;
  const cached = xpmCache.get(cacheKey);
  if (cached) return cached;

  const path = join(assetDir, name);
  if (!existsSync(path)) return undefined;

  const image = parseXpm(readFileSync(path, "utf8"));
  xpmCache.set(cacheKey, image);
  return image;
}

function parseXpm(source: string): XpmImage {
  const strings = source
    .split(/\r?\n/)
    .map((line) => line.trim().match(/^"([\s\S]*)",?$/)?.[1])
    .filter((line): line is string => line !== undefined);

  const headerIndex = strings.findIndex((line) => {
    const parts = line.trim().split(/\s+/);
    return parts.length >= 4 && parts.slice(0, 4).every((part) => /^\d+$/.test(part));
  });
  if (headerIndex === -1) throw new Error("invalid XPM: missing header");

  const [width, height, colorCount, charsPerPixel] = strings[headerIndex]
    .trim()
    .split(/\s+/)
    .slice(0, 4)
    .map((value) => Number.parseInt(value, 10));
  const colors = new Map<string, Rgba>();

  for (let i = 0; i < colorCount; i++) {
    const line = strings[headerIndex + 1 + i];
    const key = line.slice(0, charsPerPixel);
    const color = line.slice(charsPerPixel).match(/(?:^|\s)c\s+([^\s]+)/i)?.[1] ?? "None";
    colors.set(key, parseXpmColor(color));
  }

  const pixels = Buffer.alloc(width * height * 4, 0);
  const firstPixelLine = headerIndex + 1 + colorCount;
  for (let y = 0; y < height; y++) {
    const row = strings[firstPixelLine + y] ?? "";
    for (let x = 0; x < width; x++) {
      const key = row.slice(x * charsPerPixel, (x + 1) * charsPerPixel);
      const color = colors.get(key) ?? [0, 0, 0, 0];
      const offset = (y * width + x) * 4;
      pixels[offset] = color[0];
      pixels[offset + 1] = color[1];
      pixels[offset + 2] = color[2];
      pixels[offset + 3] = color[3];
    }
  }

  return { width, height, pixels };
}

function parseXpmColor(value: string): Rgba {
  if (/^none$/i.test(value)) return [0, 0, 0, 0];

  const hex = value.match(/^#([0-9a-f]{6})$/i)?.[1];
  if (hex) {
    return [
      Number.parseInt(hex.slice(0, 2), 16),
      Number.parseInt(hex.slice(2, 4), 16),
      Number.parseInt(hex.slice(4, 6), 16),
      255,
    ];
  }

  if (/^black$/i.test(value)) return [0, 0, 0, 255];
  if (/^white$/i.test(value)) return [255, 255, 255, 255];

  const gray = value.match(/^gr[ae]y(\d+)$/i)?.[1];
  if (gray) {
    const channel = Math.max(0, Math.min(255, Math.round((Number.parseInt(gray, 10) / 100) * 255)));
    return [channel, channel, channel, 255];
  }

  return [255, 0, 255, 255];
}

function blit(target: Buffer, targetWidth: number, targetHeight: number, source: XpmImage, x: number, y: number) {
  for (let yy = 0; yy < source.height; yy++) {
    const targetY = y + yy;
    if (targetY < 0 || targetY >= targetHeight) continue;

    for (let xx = 0; xx < source.width; xx++) {
      const targetX = x + xx;
      if (targetX < 0 || targetX >= targetWidth) continue;

      const sourceOffset = (yy * source.width + xx) * 4;
      const alpha = source.pixels[sourceOffset + 3];
      if (alpha === 0) continue;

      const targetOffset = (targetY * targetWidth + targetX) * 4;
      target[targetOffset] = source.pixels[sourceOffset];
      target[targetOffset + 1] = source.pixels[sourceOffset + 1];
      target[targetOffset + 2] = source.pixels[sourceOffset + 2];
      target[targetOffset + 3] = alpha;
    }
  }
}

function blitUntilX(
  target: Buffer,
  targetWidth: number,
  targetHeight: number,
  source: XpmImage,
  x: number,
  y: number,
  maxX: number,
) {
  for (let yy = 0; yy < source.height; yy++) {
    const targetY = y + yy;
    if (targetY < 0 || targetY >= targetHeight) continue;

    for (let xx = 0; xx < source.width; xx++) {
      const targetX = x + xx;
      if (targetX < 0 || targetX >= targetWidth || targetX >= maxX) continue;

      const sourceOffset = (yy * source.width + xx) * 4;
      const alpha = source.pixels[sourceOffset + 3];
      if (alpha === 0) continue;

      const targetOffset = (targetY * targetWidth + targetX) * 4;
      target[targetOffset] = source.pixels[sourceOffset];
      target[targetOffset + 1] = source.pixels[sourceOffset + 1];
      target[targetOffset + 2] = source.pixels[sourceOffset + 2];
      target[targetOffset + 3] = alpha;
    }
  }
}

function encodePngRgba(width: number, height: number, pixels: Buffer) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 4 + 1);
    raw[row] = 0;
    pixels.copy(raw, row + 1, y * width * 4, (y + 1) * width * 4);
  }

  const png = Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
  return png.toString("base64");
}

function pngChunk(type: string, data: Buffer) {
  const typeBuffer = Buffer.from(type, "ascii");
  const chunk = Buffer.alloc(8 + data.length + 4);
  chunk.writeUInt32BE(data.length, 0);
  typeBuffer.copy(chunk, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 8 + data.length);
  return chunk;
}

let crcTable: number[] | undefined;
function crc32(buffer: Buffer) {
  if (!crcTable) {
    crcTable = [];
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }

  let c = 0xffffffff;
  for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
