import { inflateSync } from "node:zlib";

import { oceanflowPng } from "./image.ts";
import {
  type Frame,
  type Key,
  matchesShortcut,
  rgb,
  runApp,
  type Rect,
  setCell,
  split,
  text,
  widthOf,
} from "tui";

// ── 設定 ──────────────────────────────────

const CONFIG = {
  fps: 60,
  /** 整條飄帶沿長度重複幾次 */
  repeats: 4,
  /**
   * 鏡頭倍率用的距離。愈小愈近。
   * 直向大小跟這個走；終端拉寬不會把圖拉扁，只會多看到旁邊。
   */
  visibleRepeats: 1,
  /**
   * 飄帶全寬，單位跟沿長度的 u 一樣。
   * 沒有貼圖時用這個；有貼圖時改對齊圖的長寬。
   */
  width: 0.18,
};

/** 鏡頭距離。愈小愈近；終端寬度不改變這個值 */
let visibleRepeats = CONFIG.visibleRepeats;
/** 畫面左緣對應的飄帶位置，0 是根部 */
let cameraU = 0;
/** 畫面中央對準的高度。0.5 是飄帶靜止時的中線 */
let cameraY = 0.5;

const ZOOM_MIN = 0.4;

/**
 * 畫面有多近。這個數不跟終端寬度走。
 * 直向位移、飄帶厚度都乘它。
 */
function cameraZoom() {
  return CONFIG.repeats / visibleRepeats;
}

/**
 * 一個半格像素對應多少飄帶長度。
 * 終端一格用 ▀ 畫上下兩點，當成正方形，所以直向、橫向同一把尺。
 */
function unitsPerPixel() {
  return 1 / (pixelHeight * cameraZoom());
}

/** 畫面左緣到右緣涵蓋的飄帶長度。拉寬時這段變長，圖本身不變形 */
function viewSpan() {
  return Math.max(0, columnCount - 1) * unitsPerPixel();
}

/** 左右不夾。貼圖沿長度重複，所以可以一直平移。上下仍留在畫面裡 */
function clampCamera() {
  cameraY = Math.max(0.05, Math.min(0.95, cameraY));
}

/** 按 r 之後，上下和縮放回到預設要花的時間，秒 */
const RECENTER_SEC = 0.5;
/** 開始回復時的時間。-1 表示沒有在回復 */
let recenterAt = -1;
let recenterFrom = 0.5;
let zoomFrom = CONFIG.visibleRepeats;

function stopRecenter() {
  recenterAt = -1;
}

/** 先快後慢，接近終點時停住 */
function easeOutCubic(t: number) {
  const x = 1 - t;
  return 1 - x * x * x;
}

/** 改縮放時，畫面中央底下的那一段飄帶留在原地 */
function easeZoom(nextRepeats: number) {
  const centerU = cameraU + viewSpan() * 0.5;
  visibleRepeats = nextRepeats;
  cameraU = centerU - viewSpan() * 0.5;
}

function syncRecenter(t: number) {
  if (recenterAt < 0) return;
  const u = (t - recenterAt) / RECENTER_SEC;
  if (u >= 1) {
    easeZoom(CONFIG.visibleRepeats);
    cameraY = 0.5;
    recenterAt = -1;
    return;
  }
  const eased = easeOutCubic(Math.max(0, u));
  easeZoom(zoomFrom + (CONFIG.visibleRepeats - zoomFrom) * eased);
  cameraY = recenterFrom + (0.5 - recenterFrom) * eased;
}

function worldU(x: number) {
  return cameraU + x * unitsPerPixel();
}

/** 以畫面上一點為準縮放，那個點底下的飄帶留在原地 */
function applyZoom(delta: number, anchorX: number, anchorY: number) {
  const zoom = cameraZoom();
  const span = viewSpan();
  const worldX = cameraU + span * anchorX;
  const worldY = cameraY + (anchorY - 0.5) / zoom;
  visibleRepeats = Math.max(
    ZOOM_MIN,
    Math.min(CONFIG.repeats, visibleRepeats + delta),
  );
  cameraU = worldX - viewSpan() * anchorX;
  cameraY = worldY - (anchorY - 0.5) / cameraZoom();
  clampCamera();
}

/** 上下滾一格改變的鏡頭距離 */
const WHEEL_ZOOM_STEP = 0.2;
/** 還沒縮完的量在這個時間尺度裡補上，畫面不會一格一格跳 */
const WHEEL_ZOOM_TAU = 0.07;

/** 還沒縮完的鏡頭距離，跟 visibleRepeats 同單位。正值是拉遠 */
let zoomDebt = 0;
let zoomAnchorX = 0.5;
let zoomAnchorY = 0.5;
let zoomClock = -1;

/** 上下滾一格。以最後一格游標所在的點為準，接下來幾幀慢慢縮過去 */
function wheelZoom(delta: number, anchorX: number, anchorY: number) {
  stopRecenter();
  zoomDebt += delta;
  zoomAnchorX = anchorX;
  zoomAnchorY = anchorY;
}

function syncWheelZoom(t: number) {
  const dt = zoomClock < 0 ? 0 : Math.min(0.1, Math.max(0, t - zoomClock));
  zoomClock = t;
  if (zoomDebt === 0 || dt === 0) return;
  let step = zoomDebt * (1 - Math.exp(-dt / WHEEL_ZOOM_TAU));
  if (Math.abs(zoomDebt - step) < 0.002) step = zoomDebt;
  const before = visibleRepeats;
  applyZoom(step, zoomAnchorX, zoomAnchorY);
  const moved = visibleRepeats - before;
  zoomDebt -= step;
  // 撞到最近或最遠，剩下同方向的量不再留著
  if (Math.abs(moved - step) > 1e-9) zoomDebt = 0;
}

/** 尼龍底色：暖白，刻意低於純白，高光再另加一層 */
const NYLON = { r: 0.86, g: 0.83, b: 0.78 };

const WIND_MIN = 0;
const WIND_MAX = 2.5;
const WIND_STEP = 0.1;

/** 光源相對鏡頭的角度。飄帶轉過去時高光會移開 */
const LIGHT = 0.62;

let wind = 0.7;

// ── 貼圖 ──────────────────────────────────

interface Texture {
  data: Uint8Array;
  width: number;
  height: number;
}

function decodePng(buf: Buffer) {
  let offset = 8;
  let width = 0;
  let height = 0;
  let bit = 0;
  let color = 0;
  let interlace = 0;
  const idat: Buffer[] = [];

  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bit = data[8] ?? 0;
      color = data[9] ?? 0;
      interlace = data[12] ?? 0;
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + length;
  }

  if (bit !== 8 || color !== 6 || interlace !== 0 || width < 1 || height < 1) {
    throw new Error("oceanflow.png 需要 8-bit、無交錯的 RGBA");
  }

  const raw = inflateSync(Buffer.concat(idat));
  const bpp = 4;
  const stride = width * bpp;
  const out = Buffer.alloc(width * height * bpp);
  let prev = Buffer.alloc(stride);
  let pos = 0;

  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };

  for (let y = 0; y < height; y++) {
    const filter = raw[pos++] ?? 0;
    const row = Buffer.alloc(stride);
    for (let i = 0; i < stride; i++) {
      const value = raw[pos++] ?? 0;
      const left = i >= bpp ? (row[i - bpp] ?? 0) : 0;
      const up = prev[i] ?? 0;
      const upLeft = i >= bpp ? (prev[i - bpp] ?? 0) : 0;
      let next = value;
      if (filter === 1) next = (value + left) & 255;
      else if (filter === 2) next = (value + up) & 255;
      else if (filter === 3) next = (value + ((left + up) >> 1)) & 255;
      else if (filter === 4) next = (value + paeth(left, up, upLeft)) & 255;
      row[i] = next;
    }
    row.copy(out, y * stride);
    prev = row;
  }

  return { data: new Uint8Array(out), width, height };
}

/** 盒狀縮小並預乘 alpha，取樣時透明邊才不會混進白邊 */
function downscale(
  src: Uint8Array,
  sw: number,
  sh: number,
  dw: number,
  dh: number,
) {
  const dst = new Uint8Array(dw * dh * 4);
  for (let y = 0; y < dh; y++) {
    const y0 = Math.floor((y * sh) / dh);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * sh) / dh));
    for (let x = 0; x < dw; x++) {
      const x0 = Math.floor((x * sw) / dw);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * sw) / dw));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let n = 0;
      for (let yy = y0; yy < y1 && yy < sh; yy++) {
        for (let xx = x0; xx < x1 && xx < sw; xx++) {
          const i = (yy * sw + xx) * 4;
          const pa = (src[i + 3] ?? 0) / 255;
          r += ((src[i] ?? 0) / 255) * pa;
          g += ((src[i + 1] ?? 0) / 255) * pa;
          b += ((src[i + 2] ?? 0) / 255) * pa;
          a += pa;
          n++;
        }
      }
      const o = (y * dw + x) * 4;
      const inv = n > 0 ? 1 / n : 0;
      dst[o] = Math.round(r * inv * 255);
      dst[o + 1] = Math.round(g * inv * 255);
      dst[o + 2] = Math.round(b * inv * 255);
      dst[o + 3] = Math.round(a * inv * 255);
    }
  }
  return dst;
}

/** 逆時針轉 90°。直式圖的上方會落到飄帶根部，文字沿著長度往尾端讀 */
function rotateQuarter(src: Texture): Texture {
  const { width, height, data } = src;
  const dstWidth = height;
  const dstHeight = width;
  const dst = new Uint8Array(data.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const s = (y * width + x) * 4;
      const nx = y;
      const ny = width - 1 - x;
      const d = (ny * dstWidth + nx) * 4;
      dst[d] = data[s] ?? 0;
      dst[d + 1] = data[s + 1] ?? 0;
      dst[d + 2] = data[s + 2] ?? 0;
      dst[d + 3] = data[s + 3] ?? 0;
    }
  }
  return { data: dst, width: dstWidth, height: dstHeight };
}

function loadTexture(): Texture | null {
  try {
    const decoded = decodePng(Buffer.from(oceanflowPng, "base64"));
    const longest = Math.max(decoded.width, decoded.height);
    const scale = Math.min(1, 720 / longest);
    const width = Math.max(1, Math.round(decoded.width * scale));
    const height = Math.max(1, Math.round(decoded.height * scale));
    return rotateQuarter({
      data: downscale(
        decoded.data,
        decoded.width,
        decoded.height,
        width,
        height,
      ),
      width,
      height,
    });
  } catch {
    return null;
  }
}

const texture = loadTexture();

const scratch = { r: 0, g: 0, b: 0, a: 0 };

function sample(texture: Texture, u: number, v: number) {
  const { data, width, height } = texture;
  let x = u * width - 0.5;
  x -= Math.floor(x / width) * width;
  if (x < 0) x += width;
  const y = Math.max(0, Math.min(height - 1, v * (height - 1)));
  const x0 = Math.floor(x) % width;
  const y0 = Math.floor(y);
  const x1 = (x0 + 1) % width;
  const y1 = Math.min(height - 1, y0 + 1);
  const fx = x - Math.floor(x);
  const fy = y - y0;
  const w00 = (1 - fx) * (1 - fy);
  const w10 = fx * (1 - fy);
  const w01 = (1 - fx) * fy;
  const w11 = fx * fy;
  const i00 = (y0 * width + x0) * 4;
  const i10 = (y0 * width + x1) * 4;
  const i01 = (y1 * width + x0) * 4;
  const i11 = (y1 * width + x1) * 4;
  scratch.r =
    ((data[i00] ?? 0) * w00 +
      (data[i10] ?? 0) * w10 +
      (data[i01] ?? 0) * w01 +
      (data[i11] ?? 0) * w11) /
    255;
  scratch.g =
    ((data[i00 + 1] ?? 0) * w00 +
      (data[i10 + 1] ?? 0) * w10 +
      (data[i01 + 1] ?? 0) * w01 +
      (data[i11 + 1] ?? 0) * w11) /
    255;
  scratch.b =
    ((data[i00 + 2] ?? 0) * w00 +
      (data[i10 + 2] ?? 0) * w10 +
      (data[i01 + 2] ?? 0) * w01 +
      (data[i11 + 2] ?? 0) * w11) /
    255;
  scratch.a =
    ((data[i00 + 3] ?? 0) * w00 +
      (data[i10 + 3] ?? 0) * w10 +
      (data[i01 + 3] ?? 0) * w01 +
      (data[i11 + 3] ?? 0) * w11) /
    255;
  return scratch;
}

const clothColor = { r: NYLON.r, g: NYLON.g, b: NYLON.b };

/** 油墨蓋在尼龍上。alpha 為 0 的地方露出布色。重複使用同一個物件，避免每像素配置 */
function cloth(u: number, v: number) {
  if (!texture) {
    clothColor.r = NYLON.r;
    clothColor.g = NYLON.g;
    clothColor.b = NYLON.b;
    return clothColor;
  }
  const ink = sample(texture, u * CONFIG.repeats, v);
  const keep = 1 - ink.a;
  clothColor.r = NYLON.r * keep + ink.r;
  clothColor.g = NYLON.g * keep + ink.g;
  clothColor.b = NYLON.b * keep + ink.b;
  return clothColor;
}

// ── 風場 ──────────────────────────────────

/**
 * 風從根部吹向尾端。
 * 三道寬弧一直都在，這是風力 0.6 的量。
 * 相位寫成 k·u − √k·s，浪才會往同一個方向跑。
 * s 只累加每一幀的速度。長浪的波速較快。
 */
const WAVES = [
  { k: 4.2, amp: 0.48, phase: 0.4 },
  { k: 7.8, amp: 0.36, phase: 2.1 },
  { k: 13.1, amp: 0.24, phase: 0.8 },
] as const;

/**
 * 風力超過 from 之後才漸進加進來。
 * 弧度仍比以前的細紋寬，加滿也不會把畫面切碎。
 */
const EXTRA_WAVES = [
  { k: 16.4, amp: 0.4, phase: 1.7, from: 0.6 },
  { k: 23.5, amp: 0.22, phase: 3.4, from: 1.05 },
] as const;

/** 左右滑動目前多出來的風力。停下來會跟著緩掉 */
let slideWind = 0;

/**
 * 箭頭設定的風力，再加上左右滑動帶起來的風。
 * 浪的速度、高低都看這個。
 */
function feltWind() {
  return Math.max(WIND_MIN, Math.min(WIND_MAX, wind + slideWind));
}

/** 超過門檻之後緩緩增加，愈高愈慢，不會直線衝上去 */
function extraGain(from: number) {
  const t = Math.max(0, feltWind() - from);
  return Math.tanh(t * 0.75);
}

/** 風勢緩緩起伏，整條飄帶一起加快或放慢，方向不變 */
function clockOf(t: number) {
  return t + Math.sin(t * 0.17) * 0.35;
}

/**
 * 上下跟翻面的幅度。
 * 風力 1 是現在的高度。低於 1 就跟著縮小，到 0 沒有風浪。
 * 超過 1 幾乎不加高，避免衝出上下緣。
 */
function waveReach() {
  const live = feltWind();
  const full = 0.2 + Math.max(0, live - 0.2) * 0.015;
  if (live >= 1) return full;
  return full * live;
}

/** 風愈大，浪跑得愈快。0.2 維持現在這種慢 */
function wavePace() {
  return 0.4 + feltWind() * 0.75;
}

/**
 * 浪已經走了多遠。只加上這一幀的速度，
 * 風力改變時畫面上的相位留在原地，從這一幀開始變快或變慢。
 * 風力不變時，這等於 wavePace() × clockOf(t)。
 */
let sailed = 0;
let lastClock = 0;

function advanceWaves(t: number) {
  const clock = clockOf(t);
  const dt = clock - lastClock;
  lastClock = clock;
  if (dt <= 0) return;
  sailed += wavePace() * dt;
}

/** 整條一起的縮放。正值是靠近一點 */
let breathZoom = 0;
/** 整條一起的左右位移，單位是飄帶長度 u */
let breathSlide = 0;
/** 放開後留著的最小速度。正值時布往左流 */
const DRIFT = 0.024;
/** 放開後速度回到最小流動的時間尺度，秒 */
const GLIDE_TAU = 0.9;
/** 放開時的加速度還會再推一小段，然後消退 */
const KICK_TAU = 0.22;
let driftTime = -1;
let dragging = false;
/** 慣性的速度上限，滑鼠一甩和觸控板一滑都一樣 */
const GLIDE_MAX = 0.7;
/** 目前的左右速度。正值往尾端，布在畫面上往左流。上下沒有慣性 */
let glideU = DRIFT;
/** 最後要維持的方向。1 往左，-1 往右 */
let cruiseSign = 1;
let kickU = 0;

interface FlickSample {
  t: number;
  u: number;
}

const flickSamples: FlickSample[] = [];

function noteFlick(t: number) {
  flickSamples.push({ t, u: cameraU });
  const cutoff = t - 0.18;
  while (flickSamples.length > 1 && flickSamples[0]!.t < cutoff)
    flickSamples.shift();
}

/** 少於這麼多格只算點一下，幾乎不甩。拖過 FLICK_FULL 格，慣性才算滿 */
const FLICK_SLOP = 6;
const FLICK_FULL = 28;

/** 距離不夠時把慣性收掉。0 到 1，中間用 smoothstep，避免短拖被算成超快 */
function flickGain(columnsMoved: number) {
  const t = Math.max(
    0,
    Math.min(1, (columnsMoved - FLICK_SLOP) / (FLICK_FULL - FLICK_SLOP)),
  );
  return t * t * (3 - 2 * t);
}

function releaseFlick() {
  kickU = 0;
  const count = flickSamples.length;
  const first = flickSamples[0];
  const mid = flickSamples[Math.floor(count / 2)];
  const last = flickSamples[count - 1];
  flickSamples.length = 0;
  if (!first || !last || count < 2) return;
  const span = Math.max(0.016, last.t - first.t);
  let speed = (last.u - first.u) / span;
  let kick = 0;
  if (mid && mid.t > first.t && last.t > mid.t) {
    const dt1 = mid.t - first.t;
    const dt2 = last.t - mid.t;
    const v1u = (mid.u - first.u) / dt1;
    const v2u = (last.u - mid.u) / dt2;
    speed = v2u;
    kick = (v2u - v1u) / dt2;
  }
  const columnsMoved = Math.abs(last.u - first.u) / unitsPerPixel();
  const gain = flickGain(columnsMoved);
  if (gain > 0 && speed !== 0) cruiseSign = speed < 0 ? -1 : 1;
  const cruise = cruiseSign * DRIFT;
  glideU = Math.max(
    -GLIDE_MAX,
    Math.min(GLIDE_MAX, cruise + (speed - cruise) * gain),
  );
  kickU = Math.max(-6, Math.min(6, kick * gain));
}

// ── 左右滾動（觸控板雙指、滑鼠橫向滾輪） ──
//
// 終端只送一格一格的滾動，沒有「手指放開」的事件。
// 放開後系統還會補送一串越來越慢的同向滾動，那是系統自己的慣性。
// 這裡不去猜手指何時離開：每一格先記成待走的欄數，平順補上；
// 夠快的滾動同時把速度交給滑行，之後的同向滾動若比滑行慢，就由滑行吸收。

/** 滾一格移動的欄數 */
const SCROLL_COLUMNS = 3;
/** 待走的欄數在這個時間尺度裡補上，畫面不會一格一格跳 */
const SCROLL_FOLLOW_TAU = 0.05;
/** 估速度看的時間，秒。終端常把同一幀的幾格一起送來，要看一小段才準 */
const SCROLL_WINDOW = 0.1;
/** 隔這麼久沒有滾動，下一格算新的一手 */
const SCROLL_GESTURE_GAP = 0.2;
/** 每秒欄數。比 SCROLL_SLOW 慢的滾動不留慣性，慢慢對位不會滑走；到 SCROLL_FLING 全留 */
const SCROLL_SLOW = 20;
const SCROLL_FLING = 70;
/** 往反方向滾時，原本的滑行在這個時間尺度裡煞住 */
const SCROLL_BRAKE_TAU = 0.07;

interface ScrollSample {
  t: number;
  columns: number;
}

const scrollSamples: ScrollSample[] = [];
/** 還沒走完的滾動，以畫面欄數計。正值時 cameraU 增加 */
let scrollDebt = 0;
/** 這一手的方向，1 是 cameraU 增加，0 表示還沒開始 */
let scrollSign = 0;
/** 這一手走過的欄數。跟滑鼠一樣，太短不甩 */
let scrollTravel = 0;
let scrollLast = -1;
/** 這一手開始時，同方向還在滑的速度。滑行中再甩一次會疊上去 */
let scrollCarry = 0;
let scrollStart = -1;
/** 這一幀補位走的速度，u／秒。風力要算進去 */
let followU = 0;

function clearScroll() {
  scrollSamples.length = 0;
  scrollDebt = 0;
  scrollSign = 0;
  scrollTravel = 0;
  scrollLast = -1;
  scrollCarry = 0;
  followU = 0;
}

/** 時間窗裡的滾動速度，每秒欄數。最早那一批只當起點。還量不出來時回傳 null */
function scrollRate(t: number) {
  const first = scrollSamples[0];
  if (!first) return null;
  const span = t - first.t;
  if (span < 0.012) return null;
  let columns = 0;
  for (const sample of scrollSamples) {
    if (sample.t > first.t) columns += sample.columns;
  }
  return columns / span;
}

/** 慢的滾動不留慣性，快的全留。中間用 smoothstep 接起來 */
function flingGain(columnsPerSecond: number) {
  const x =
    (Math.abs(columnsPerSecond) - SCROLL_SLOW) / (SCROLL_FLING - SCROLL_SLOW);
  const t = Math.max(0, Math.min(1, x));
  return t * t * (3 - 2 * t);
}

/** 這一手夠快，就把滑行拉到這個速度。只往上拉，系統補送的慢滾動不會拖慢滑行 */
function pushGlide(t: number) {
  const rate = scrollRate(t);
  if (rate === null || rate * scrollSign <= 0) return;
  const gain = flickGain(scrollTravel) * flingGain(rate);
  if (gain <= 0) return;
  const carry = scrollCarry * Math.exp(-(t - scrollStart) / GLIDE_TAU);
  const want = Math.min(
    GLIDE_MAX,
    carry + Math.abs(rate) * unitsPerPixel() * gain,
  );
  if (want <= glideU * scrollSign) return;
  glideU = scrollSign * want;
  cruiseSign = scrollSign;
  kickU = 0;
}

/** 左右滾一格。columns 是畫面欄數，正值時 cameraU 增加 */
function scrollBy(t: number, columns: number) {
  if (dragging) {
    const deltaU = columns * unitsPerPixel();
    cameraU += deltaU;
    noteSlide(t, deltaU);
    noteFlick(t);
    return;
  }
  const sign = columns > 0 ? 1 : -1;
  if (
    sign !== scrollSign ||
    scrollLast < 0 ||
    t - scrollLast > SCROLL_GESTURE_GAP
  ) {
    scrollSamples.length = 0;
    scrollTravel = 0;
    scrollSign = sign;
    scrollStart = t;
    scrollCarry = glideU * sign > DRIFT ? Math.abs(glideU) - DRIFT : 0;
  }
  scrollLast = t;
  scrollTravel += Math.abs(columns);
  scrollDebt += columns;
  scrollSamples.push({ t, columns });
  while (scrollSamples.length > 2 && scrollSamples[1]!.t <= t - SCROLL_WINDOW) {
    scrollSamples.shift();
  }
  pushGlide(t);
}

/**
 * 滑行超出閒置流動的那段，算是付掉同方向待走的欄數；剩下的再平順補上。
 * 待走的方向跟滑行相反，表示手往回滾，滑行在 coast 裡先煞住。
 */
function followScroll(dt: number, glideStep: number) {
  followU = 0;
  if (scrollDebt === 0) return;
  const perColumn = unitsPerPixel();
  const paid = (glideStep - cruiseSign * DRIFT * dt) / perColumn;
  if (paid * scrollDebt > 0) {
    scrollDebt = Math.abs(paid) >= Math.abs(scrollDebt) ? 0 : scrollDebt - paid;
  }
  let move = scrollDebt * (1 - Math.exp(-dt / SCROLL_FOLLOW_TAU));
  if (Math.abs(scrollDebt - move) < 0.02) move = scrollDebt;
  scrollDebt -= move;
  cameraU += move * perColumn;
  followU = (move * perColumn) / dt;
}

/**
 * 沒有在拖的時候，左右用放開時的速度和加速度繼續走，
 * 再慢慢回到同一方向的最小速度。上下停在放開的位置。
 */
function coast(t: number) {
  if (driftTime < 0) {
    driftTime = t;
    return;
  }
  const dt = Math.min(0.1, Math.max(0, t - driftTime));
  driftTime = t;
  if (dragging || dt === 0) return;
  if (scrollDebt * glideU < 0 && Math.abs(glideU) > DRIFT * 1.5) {
    glideU *= Math.exp(-dt / SCROLL_BRAKE_TAU);
    kickU = 0;
  }
  kickU *= Math.exp(-dt / KICK_TAU);
  glideU += kickU * dt;
  const relax = 1 - Math.exp(-dt / GLIDE_TAU);
  glideU += (cruiseSign * DRIFT - glideU) * relax;
  const glideStep = glideU * dt;
  cameraU += glideStep;
  followScroll(dt, glideStep);
}

/** 比這慢的左右移動不加算風力。閒置時的最小流動遠低於此 */
const SLIDE_QUIET = 0.22;
/** 多快算明顯的一甩。再快也只逼近 SLIDE_WIND，不會直線衝頂 */
const SLIDE_SPEED = 0.55;
/** 快速左右滑最多加上的風力 */
const SLIDE_WIND = 1.35;
/** 加快時跟上手勢的時間，秒 */
const SLIDE_RISE = 0.1;
/** 慢下來時風力退去的時間，秒 */
const SLIDE_FALL = 0.35;

/** 這一次拖曳的左右速度，單位是飄帶長度 u／秒 */
let slideSpeed = 0;
/** 同一時刻裡還沒換算成速度的位移 */
let slidePending = 0;
let slideMark = -1;
let slideClock = -1;

function noteSlide(t: number, deltaU: number) {
  if (slideMark < 0) {
    slideMark = t;
    slidePending = deltaU;
    return;
  }
  const dt = t - slideMark;
  slidePending += deltaU;
  if (dt <= 0.004) return;
  slideSpeed = slidePending / dt;
  slidePending = 0;
  slideMark = t;
}

/** 正在拖時用手的速度，手停著不動就讓速度自己掉下去。沒在拖時看滑行加上滾動補位 */
function motionSpeed(t: number) {
  if (!dragging) return glideU + followU;
  if (slideMark < 0) return 0;
  const idle = t - slideMark;
  if (idle <= 0.04) return slideSpeed;
  return slideSpeed * Math.exp(-(idle - 0.04) / 0.12);
}

function slideTarget(speed: number) {
  const excess = Math.max(0, Math.abs(speed) - SLIDE_QUIET);
  return Math.tanh(excess / SLIDE_SPEED) * SLIDE_WIND;
}

function syncSlideWind(t: number) {
  const target = slideTarget(motionSpeed(t));
  if (slideClock < 0) {
    slideClock = t;
    return;
  }
  const dt = Math.min(0.1, Math.max(0, t - slideClock));
  slideClock = t;
  if (dt === 0) return;
  const tau = target >= slideWind ? SLIDE_RISE : SLIDE_FALL;
  slideWind += (target - slideWind) * (1 - Math.exp(-dt / tau));
  if (slideWind < 0.0001) slideWind = 0;
}

/**
 * 慢呼吸不跟風力歸零。
 * 上下仍有很淺的相位差；縮放和左右是整條一起的，所以不是另一道浪。
 */
function syncBreath(t: number) {
  const phase = t * 1.05;
  const deep = t * 0.46 + 1.3;
  breathZoom = Math.sin(phase + 0.4) * 0.04;
  breathSlide = Math.sin(t * 0.71 + 0.8) * 0.012 + Math.sin(deep) * 0.005;
}

function breathAt(u: number, t: number) {
  const phase = t * 1.05 - u * 0.65;
  const deep = t * 0.46 + 1.3;
  return {
    lift: Math.sin(phase) * 0.0062 + Math.sin(deep) * 0.0022,
    roll: Math.sin(phase + 0.9) * 0.08,
  };
}

/** 鏡頭上的 u，再加上呼吸的左右位移，並以畫面中央為準輕輕縮放 */
function ribbonU(x: number) {
  const mid = (Math.max(1, columnCount) - 1) * 0.5;
  const origin = worldU(mid) + breathSlide;
  return origin + ((x - mid) * unitsPerPixel()) / (1 + breathZoom);
}

/** 同一組行進波：lift 是上下，roll 是落後四分之一週期的翻面 */
function wavesAt(u: number) {
  let lift = 0;
  let roll = 0;
  for (let i = 0; i < WAVES.length; i++) {
    const wave = WAVES[i]!;
    const phase = wave.k * u - Math.sqrt(wave.k) * sailed + wave.phase;
    lift += wave.amp * Math.sin(phase);
    roll += wave.amp * Math.cos(phase);
  }
  for (let i = 0; i < EXTRA_WAVES.length; i++) {
    const wave = EXTRA_WAVES[i]!;
    const gain = extraGain(wave.from);
    if (gain <= 0) continue;
    const phase = wave.k * u - Math.sqrt(wave.k) * sailed + wave.phase;
    const amp = wave.amp * gain;
    lift += amp * Math.sin(phase);
    roll += amp * Math.cos(phase);
  }
  return { lift, roll };
}

// ── 飄帶形狀 ──────────────────────────────

const STRIDE = 5;
let geom = new Float32Array(0);
let columnCount = 1;
/** 直向時飄帶由上往下，columnCount 沿畫面高度算，pixelHeight 沿寬度算 */
let vertical = false;
/** 舞台高度，以半格像素計。一列終端格是兩點 */
let pixelHeight = 2;

function syncViewport(columns: number, cellRows: number) {
  columnCount = Math.max(1, vertical ? cellRows * 2 : columns);
  pixelHeight = Math.max(2, vertical ? columns : cellRows * 2);
}

/** 飄帶全寬。跟貼圖的長寬對齊，畫面上的印刷才不會被拉寬或壓扁 */
function ribbonBreadth() {
  if (!texture || texture.width < 1 || texture.height < 1) return CONFIG.width;
  return texture.height / (texture.width * CONFIG.repeats);
}

/**
 * 飄帶在世界裡彎、轉。鏡頭再把這一段放到畫面上。
 * 上下跟翻面來自同一組往尾端走的浪。
 * 風變大時從這一幀開始加快，已經走出的相位不會被重算。
 */
function writeRibbon(u: number, t: number, out: Float32Array, offset: number) {
  const wave = wavesAt(u);
  const breath = breathAt(u, t);
  const reach = waveReach();
  const raw = reach * wave.lift;
  const scale = 1 + breathZoom;
  const worldCenter = 0.5 + (Math.tanh(raw * 1.05) * 0.2 + breath.lift) * scale;
  const zoom = cameraZoom();
  const center = 0.5 + (worldCenter - cameraY) * zoom;

  // 翻面跟浪走，只讓飄帶變窄、高光移動，平面上看不到背面
  const rawTwist = reach * wave.roll * 0.95 + breath.roll;
  const twist = Math.tanh(rawTwist / 1.15) * 1.05;

  const half =
    Math.max(0.004, ribbonBreadth() * 0.5 * Math.abs(Math.cos(twist))) *
    zoom *
    scale;
  const lit = Math.max(0, Math.cos(twist - LIGHT));
  const weave = 0.985 + 0.015 * Math.sin(u * 190);
  const diffuse = (0.9 + 0.08 * lit) * weave;
  const spec = Math.pow(lit, 36);
  const sheen = Math.pow(lit, 8);

  out[offset] = center;
  out[offset + 1] = half;
  out[offset + 2] = diffuse;
  out[offset + 3] = spec;
  out[offset + 4] = sheen;
}

function shadePixel(x: number, y: number, height: number) {
  const o = x * STRIDE;
  const center = geom[o] ?? 0.5;
  const half = geom[o + 1] ?? 0.01;
  const diffuse = geom[o + 2] ?? 1;
  const spec = geom[o + 3] ?? 0;
  const sheen = geom[o + 4] ?? 0;

  const v = y / Math.max(1, height - 1);
  const dist = Math.abs(v - center);
  const pixel = 1 / Math.max(1, height - 1);
  if (dist >= half + pixel) return -1;

  const across = Math.max(-1, Math.min(1, (v - center) / half));
  const color = cloth(ribbonU(x), (across + 1) / 2);

  const body = 1 - Math.pow(Math.abs(across), 4) * 0.16;
  const rim = Math.pow(Math.abs(across), 18) * 0.1;
  // 高光窄而克制，峰值停在暖白，不衝到純白
  const gloss = spec * 0.05 + sheen * 0.028 + rim * 0.05;
  const r = color.r * diffuse * body + gloss * 0.95;
  const g = color.g * diffuse * body + gloss * 0.97;
  const b = color.b * diffuse * body + gloss;
  return rgb(r, g, b);
}

const UPPER = 0x2580;
const LOWER = 0x2584;
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
const THRESHOLDS = BAYER.map((value) => (value + 0.5) / 16);

/**
 * 只畫飄帶。外面留終端原本的底，不鋪色，也不做抖動花紋。
 * 只有下半格有布時改用 ▄，空的上半格才不會被終端的字色畫成白點。
 */
function drawRibbon(frame: Frame, rect: Rect) {
  const cells = frame.cells;
  const styles = frame.styles;
  const left = Math.max(0, rect.x | 0);
  const top = Math.max(0, rect.y | 0);
  const right = Math.min(cells.columns, (rect.x + rect.columns) | 0);
  const bottom = Math.min(cells.rows, (rect.y + rect.rows) | 0);
  const height = rect.rows * 2;
  for (let row = top; row < bottom; row++) {
    const y = (row - rect.y) * 2;
    for (let column = left; column < right; column++) {
      const x = column - rect.x;
      // 直向是橫向順時針轉 90°，橫跨飄帶的方向要反過來，字才不會變鏡像
      const across = rect.columns - 1 - x;
      const upper = vertical
        ? shadePixel(y, across, rect.columns)
        : shadePixel(x, y, height);
      const lower = vertical
        ? shadePixel(y + 1, across, rect.columns)
        : shadePixel(x, y + 1, height);
      if (upper < 0 && lower < 0) continue;
      if (upper >= 0 && lower >= 0) {
        const at = ((y & 3) << 2) | (x & 3);
        const style = styles.rgb(
          upper,
          lower,
          THRESHOLDS[at] ?? 0.5,
          THRESHOLDS[(at + 4) & 15] ?? 0.5,
        );
        setCell(cells, column, row, UPPER, style);
        continue;
      }
      if (upper >= 0) {
        setCell(cells, column, row, UPPER, styles.colors(upper, -1));
        continue;
      }
      setCell(cells, column, row, LOWER, styles.colors(lower, -1));
    }
  }
}

// ── 畫面 ──────────────────────────────────

function nudgeWind(delta: number) {
  const next = Math.round((wind + delta) * 10) / 10;
  wind = Math.max(WIND_MIN, Math.min(WIND_MAX, next));
}

/** 風力立刻回到 0.7。上下和縮放用同一段緩出回到預設，左右中央和慣性留著 */
function resetView(now: number) {
  wind = 0.7;
  zoomDebt = 0;
  const zoomHome = Math.abs(visibleRepeats - CONFIG.visibleRepeats) < 0.0001;
  const yHome = Math.abs(cameraY - 0.5) < 0.001;
  if (zoomHome && yHome) {
    visibleRepeats = CONFIG.visibleRepeats;
    cameraY = 0.5;
    recenterAt = -1;
    return;
  }
  zoomFrom = visibleRepeats;
  recenterFrom = cameraY;
  recenterAt = now;
}

function drawFooter(frame: Frame, footer: Rect) {
  const label = `×${cameraZoom().toFixed(1)}  WIND ${feltWind().toFixed(1)}`;
  const labelWidth = widthOf(label);
  const labelX = Math.max(footer.x, footer.x + footer.columns - labelWidth - 1);
  text(frame, labelX, footer.y, label, frame.theme.muted);

  const hint = vertical
    ? "drag pan   scroll ↕pan ↔zoom   ↑↓ wind   v   r   q"
    : "drag pan   scroll ↕zoom ↔pan   ↑↓ wind   v   r   q";
  if (footer.x + 1 + widthOf(hint) < labelX - 1) {
    text(frame, footer.x + 1, footer.y, hint, frame.theme.muted);
  }
}

function view(frame: Frame) {
  const [stage, footer] = split(frame.rect, "rows", [-1, 1]);
  if (!stage || !footer) return;

  const time = frame.time / 1000;
  syncViewport(stage.columns, stage.rows);
  syncBreath(time);
  coast(time);
  syncWheelZoom(time);
  syncSlideWind(time);
  syncRecenter(time);
  advanceWaves(time);

  if (geom.length < columnCount * STRIDE) {
    geom = new Float32Array(columnCount * STRIDE);
  }
  for (let x = 0; x < columnCount; x++) {
    writeRibbon(ribbonU(x), time, geom, x * STRIDE);
  }

  drawRibbon(frame, stage);
  drawFooter(frame, footer);
}

let dragX = -1;
let dragY = -1;

function keys(key: Key, frame: Frame) {
  syncViewport(frame.rect.columns, Math.max(1, frame.rect.rows - 1));
  if (key.event === "release") return false;

  if (matchesShortcut(key, "q")) {
    process.exit(0);
  }
  if (key.mouse) {
    const mouse = key.mouse;
    const columns = Math.max(1, frame.rect.columns);
    const rows = Math.max(1, frame.rect.rows - 1);
    const screenX =
      columns <= 1 ? 0 : Math.max(0, Math.min(1, mouse.x / (columns - 1)));
    const screenY = Math.max(0, Math.min(1, mouse.y / rows));
    // anchorX 沿飄帶，anchorY 橫跨飄帶
    const anchorX = vertical ? screenY : screenX;
    const anchorY = vertical ? 1 - screenX : screenY;
    // 直向時滾輪跟著轉：上下平移，左右縮放
    let action: string = mouse.action;
    if (vertical) {
      if (action === "scroll-up") action = "scroll-left";
      else if (action === "scroll-down") action = "scroll-right";
      else if (action === "scroll-left") action = "scroll-up";
      else if (action === "scroll-right") action = "scroll-down";
    }
    if (action === "scroll-up") {
      wheelZoom(-WHEEL_ZOOM_STEP, anchorX, anchorY);
      return true;
    }
    if (action === "scroll-down") {
      wheelZoom(WHEEL_ZOOM_STEP, anchorX, anchorY);
      return true;
    }
    if (action === "scroll-left" || action === "scroll-right") {
      const step = (action === "scroll-left" ? -1 : 1) * SCROLL_COLUMNS;
      scrollBy(frame.time / 1000, step);
      return true;
    }
    if (mouse.action === "press" && mouse.button === "left") {
      dragX = mouse.x;
      dragY = mouse.y;
      dragging = true;
      clearScroll();
      flickSamples.length = 0;
      kickU = 0;
      slideSpeed = 0;
      slidePending = 0;
      slideMark = frame.time / 1000;
      noteFlick(frame.time / 1000);
      return true;
    }
    if (mouse.action === "release" || mouse.button !== "left") {
      if (dragging && mouse.action === "release") releaseFlick();
      else flickSamples.length = 0;
      dragging = false;
      dragX = -1;
      dragY = -1;
      return mouse.action === "release";
    }
    if (mouse.action !== "drag" || dragX < 0) {
      dragX = mouse.x;
      dragY = mouse.y;
      return false;
    }
    const dx = mouse.x - dragX;
    const dy = mouse.y - dragY;
    dragX = mouse.x;
    dragY = mouse.y;
    // 一列是兩個半格像素
    const deltaU = -(vertical ? dy * 2 : dx) * unitsPerPixel();
    const across = vertical ? -dx / columns : dy / rows;
    cameraU += deltaU;
    cameraY -= across / cameraZoom();
    if (across !== 0) stopRecenter();
    clampCamera();
    noteSlide(frame.time / 1000, deltaU);
    noteFlick(frame.time / 1000);
    return true;
  }

  if (matchesShortcut(key, "v")) {
    vertical = !vertical;
    clearScroll();
    flickSamples.length = 0;
    dragging = false;
    dragX = -1;
    return true;
  }
  if (matchesShortcut(key, "r")) {
    resetView(frame.time / 1000);
    return true;
  }
  if (matchesShortcut(key, "up") || matchesShortcut(key, "shift+up")) {
    nudgeWind(WIND_STEP);
    return true;
  }
  if (matchesShortcut(key, "down") || matchesShortcut(key, "shift+down")) {
    nudgeWind(-WIND_STEP);
    return true;
  }
  return false;
}

export const ribbonOptions = {
  fps: CONFIG.fps,
  mouse: true,
  view,
  keys,
};

// Node 直接跑時 argv[1] 是 .ts；scriptc 編譯後 argv[1] 是二進位路徑，
// import.meta.url 仍指向原始 .ts，兩者不相等。改用 import.meta.main。
if (import.meta.main) {
  runApp(ribbonOptions);
}
