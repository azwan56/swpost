import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import sharp from 'sharp';
import {
  buildSpectralLUT,
  LUT_SIZE,
  SHAPER,
  clamp,
  decodeSRGB,
  encodeSRGB
} from '../src/spektra/spectralFallback.js';
import { conditionLinearScene } from '../src/spektra/rawTone.js';
import {
  SPEKTRA_UI_DEFAULTS,
  buildEngineParams,
  extractMaterialOptions,
  cameraGains
} from '../src/spektra/defaults.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SPEKTRA_ROOT = path.join(__dirname, '../public/spektra');
const SPEKTRA_PROFILES_DIR = path.join(SPEKTRA_ROOT, 'profiles');

const FILM_NAME_ZH_FALLBACK = {
  cinestill_800t: 'CineStill 800T',
  fujifilm_c200: 'Fujifilm C200',
  fujifilm_provia_100f: 'Provia 100F',
  ilford_hp5_plus_400: 'Ilford HP5 Plus 400',
  kodak_gold_200: 'Kodak Gold 200',
  kodak_kodachrome_64: 'Kodachrome 64',
  kodak_portra_400: 'Kodak Portra 400',
  kodak_tmax_100: 'Kodak T-Max 100'
};

// Precomputed 8-bit sRGB -> linear float LUT
const SRGB_TO_LINEAR = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  SRGB_TO_LINEAR[i] = decodeSRGB(i / 255);
}

let cachedCatalog = null;
const rawProfileCache = new Map();
const mergedProfileCache = new Map();
const lutCache = new Map();
const MAX_LUT_CACHE = 12;

// Sequential concurrency-1 queue keeps Node.js RSS well below PM2's 400M ceiling
let spektraQueue = Promise.resolve();

function loadCatalogSync() {
  if (!cachedCatalog) {
    const raw = fs.readFileSync(path.join(SPEKTRA_ROOT, 'stock-catalog.json'), 'utf8');
    cachedCatalog = JSON.parse(raw);
  }
  return cachedCatalog;
}

function loadRawProfile(id) {
  if (!/^[a-z0-9_]+$/.test(String(id || ''))) {
    throw new Error(`无效胶片/相纸编号: ${id}`);
  }
  if (!rawProfileCache.has(id)) {
    const filePath = path.join(SPEKTRA_PROFILES_DIR, `${id}.json`);
    if (!fs.existsSync(filePath)) {
      throw new Error(`找不到光谱配置文件: ${id}`);
    }
    rawProfileCache.set(id, JSON.parse(fs.readFileSync(filePath, 'utf8')));
  }
  return rawProfileCache.get(id);
}

function loadMergedProfile(id, seen = new Set()) {
  if (mergedProfileCache.has(id)) return mergedProfileCache.get(id);
  if (seen.has(id)) throw new Error(`配置存在循环引用: ${id}`);
  seen.add(id);
  const raw = loadRawProfile(id);
  if (raw.derived_from) {
    const base = loadMergedProfile(raw.derived_from, seen);
    const merged = {
      ...base,
      info: { ...base.info, ...raw.info, stock: id },
      metadata: { base: base.metadata, alias: raw.metadata },
      data: base.data
    };
    mergedProfileCache.set(id, merged);
    return merged;
  }
  mergedProfileCache.set(id, raw);
  return raw;
}

function resolveDefaultPaper(catalog, filmId, requestedPaper) {
  const stocks = Array.isArray(catalog?.stocks) ? catalog.stocks : [];
  const film = stocks.find((s) => s.id === filmId && s.stage === 'filming');
  if (!filmId || filmId === 'none' || film?.type === 'positive') {
    return 'none';
  }
  if (requestedPaper && requestedPaper !== 'none') {
    const validPaper = stocks.find((s) => s.id === requestedPaper && s.stage === 'printing');
    if (validPaper) {
      if (film?.monochrome && !validPaper.monochrome) return 'ilford_multigrade_iv_rc';
      if (!film?.monochrome && validPaper.monochrome) return 'kodak_portra_endura';
      return validPaper.id;
    }
  }
  if (film?.monochrome) return 'ilford_multigrade_iv_rc';
  if (film?.use === 'cine') return 'kodak_2383';
  return 'kodak_portra_endura';
}

function getOrBuildLUT(filmId, paperId, engineParams) {
  const matOpts = extractMaterialOptions(engineParams);
  const key = JSON.stringify([filmId, paperId, matOpts]);
  if (lutCache.has(key)) {
    const existing = lutCache.get(key);
    // Refresh LRU order
    lutCache.delete(key);
    lutCache.set(key, existing);
    return existing;
  }
  const filmProf = loadMergedProfile(filmId);
  const paperProf = ['none', 'di'].includes(paperId) ? null : loadMergedProfile(paperId);
  const lut = buildSpectralLUT(filmProf, paperProf, matOpts);
  lutCache.set(key, lut);
  if (lutCache.size > MAX_LUT_CACHE) {
    lutCache.delete(lutCache.keys().next().value);
  }
  return lut;
}

function decodeBase64ToBuffer(base64Str) {
  const clean = String(base64Str || '').replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '');
  return Buffer.from(clean, 'base64');
}

function hash2D(x, y) {
  let a = Math.imul(x ^ 7321, 374761393) ^ Math.imul(y ^ 1987, 668265263);
  a = Math.imul(a ^ (a >>> 13), 1274126177);
  return ((a ^ (a >>> 16)) >>> 0) / 4294967295;
}

const HALATION_DIRS = Array.from({ length: 8 }, (_, i) => [
  Math.cos((i * Math.PI) / 4),
  Math.sin((i * Math.PI) / 4)
]);

/**
 * Zero-allocation inner pixel loop matching src/spektra/spectralFallback.js math,
 * yielding periodically to the event loop so job status polls stay snappy.
 */
async function renderSpectralCloudFast({ floatRGB, width, height, params: p, lut }) {
  const n = width * height;
  const outRgb = new Uint8Array(n * 3);

  const gains = cameraGains(p);
  const gainR = gains[0] * (2 ** (p.cameraExposure || 0));
  const gainG = gains[1] * (2 ** (p.cameraExposure || 0));
  const gainB = gains[2] * (2 ** (p.cameraExposure || 0));

  const mm = p.filmLongMm || 36;
  const halationAmt = p.halation || 0;
  const halationActive = halationAmt > 0;
  const halationRadius = width * 0.00185 * (35 / mm) * (p.antihalationRemoved ? 2.4 : 1);
  const halationMult = (halationAmt / 100) * (p.antihalationRemoved ? 3.5 : 1);

  const grainAmount = ((p.grain || 0) / 100) * 0.085;
  const grainActive = grainAmount > 0;
  const cell = (3200 / (p.format === '120' ? 1 : 1.8)) * (35 / mm);
  const chroma = (p.grainChroma || 0) / 100;

  const vigFactor = (p.vignette || 0) / 100;
  const temp = p.temperature || 0;
  const tempR = 1 + temp * 0.002;
  const tempB = 1 - temp * 0.002;
  const postExpGain = 2 ** (p.exposure || 0);
  const contrastScale = 1 + (p.contrast || 0) / 100;
  const satScale = 1 + (p.saturation || 0) / 100;

  const size = LUT_SIZE;
  const sizeMinus1 = size - 1;
  const sizeMinus2 = size - 2;
  const invShaper = 1 / SHAPER;
  const invLog2 = 1 / Math.LN2;
  const wMinus1 = width - 1;
  const hMinus1 = height - 1;
  const aspect = height / width;

  for (let y = 0; y < height; y++) {
    const v = y / height;
    const ny = grainActive ? Math.floor(v * cell * aspect) : 0;
    const dv2 = (v - 0.5) * (v - 0.5);

    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const u = x / width;
      const idx = i * 3;

      let rLin = floatRGB[idx] * gainR;
      let gLin = floatRGB[idx + 1] * gainG;
      let bLin = floatRGB[idx + 2] * gainB;

      if (halationActive) {
        let glowR = 0;
        let glowG = 0;
        let glowB = 0;
        for (let d = 0; d < 8; d++) {
          let sx = Math.round(x + HALATION_DIRS[d][0] * halationRadius);
          let sy = Math.round(y + HALATION_DIRS[d][1] * halationRadius);
          if (sx < 0) sx = 0;
          else if (sx > wMinus1) sx = wMinus1;
          if (sy < 0) sy = 0;
          else if (sy > hMinus1) sy = hMinus1;
          const sIdx = (sy * width + sx) * 3;
          const sr = floatRGB[sIdx] * gainR - 0.35;
          const sg = floatRGB[sIdx + 1] * gainG - 0.35;
          const sb = floatRGB[sIdx + 2] * gainB - 0.35;
          if (sr > 0) glowR += sr * 0.125;
          if (sg > 0) glowG += sg * 0.125;
          if (sb > 0) glowB += sb * 0.125;
        }
        rLin += glowR * 0.65 * halationMult;
        gLin += glowG * 0.12 * halationMult;
        bLin += glowB * 0.01 * halationMult;
      }

      // Sample 3D LUT without heap allocations
      const q0Raw = (Math.log(1 + (rLin > 0 ? rLin : 0) * 16) * invLog2) * invShaper;
      const q1Raw = (Math.log(1 + (gLin > 0 ? gLin : 0) * 16) * invLog2) * invShaper;
      const q2Raw = (Math.log(1 + (bLin > 0 ? bLin : 0) * 16) * invLog2) * invShaper;

      const q0 = (q0Raw < 0 ? 0 : q0Raw > 1 ? 1 : q0Raw) * sizeMinus1;
      const q1 = (q1Raw < 0 ? 0 : q1Raw > 1 ? 1 : q1Raw) * sizeMinus1;
      const q2 = (q2Raw < 0 ? 0 : q2Raw > 1 ? 1 : q2Raw) * sizeMinus1;

      const lo0 = q0 >= sizeMinus2 ? sizeMinus2 : Math.floor(q0);
      const lo1 = q1 >= sizeMinus2 ? sizeMinus2 : Math.floor(q1);
      const lo2 = q2 >= sizeMinus2 ? sizeMinus2 : Math.floor(q2);

      const f0 = q0 - lo0;
      const f1 = q1 - lo1;
      const f2 = q2 - lo2;
      const nf0 = 1 - f0;
      const nf1 = 1 - f1;
      const nf2 = 1 - f2;

      const strideZ = size * size;
      const base000 = (lo2 * strideZ + lo1 * size + lo0) * 4;
      const base100 = base000 + 4;
      const base010 = base000 + size * 4;
      const base110 = base010 + 4;
      const base001 = base000 + strideZ * 4;
      const base101 = base001 + 4;
      const base011 = base001 + size * 4;
      const base111 = base011 + 4;

      const w000 = nf0 * nf1 * nf2;
      const w100 = f0 * nf1 * nf2;
      const w010 = nf0 * f1 * nf2;
      const w110 = f0 * f1 * nf2;
      const w001 = nf0 * nf1 * f2;
      const w101 = f0 * nf1 * f2;
      const w011 = nf0 * f1 * f2;
      const w111 = f0 * f1 * f2;

      let outR =
        lut[base000] * w000 + lut[base100] * w100 + lut[base010] * w010 + lut[base110] * w110 +
        lut[base001] * w001 + lut[base101] * w101 + lut[base011] * w011 + lut[base111] * w111;
      let outG =
        lut[base000 + 1] * w000 + lut[base100 + 1] * w100 + lut[base010 + 1] * w010 + lut[base110 + 1] * w110 +
        lut[base001 + 1] * w001 + lut[base101 + 1] * w101 + lut[base011 + 1] * w011 + lut[base111 + 1] * w111;
      let outB =
        lut[base000 + 2] * w000 + lut[base100 + 2] * w100 + lut[base010 + 2] * w010 + lut[base110 + 2] * w110 +
        lut[base001 + 2] * w001 + lut[base101 + 2] * w101 + lut[base011 + 2] * w011 + lut[base111 + 2] * w111;

      // Post effects: exposure/temp + contrast + saturation
      if (temp !== 0 || postExpGain !== 1) {
        outR = encodeSRGB(decodeSRGB(outR > 0 ? outR : 0) * postExpGain * tempR);
        outG = encodeSRGB(decodeSRGB(outG > 0 ? outG : 0) * postExpGain);
        outB = encodeSRGB(decodeSRGB(outB > 0 ? outB : 0) * postExpGain * tempB);
      }
      if (contrastScale !== 1) {
        outR = (outR - 0.5) * contrastScale + 0.5;
        outG = (outG - 0.5) * contrastScale + 0.5;
        outB = (outB - 0.5) * contrastScale + 0.5;
      }
      if (satScale !== 1) {
        const lum = outR * 0.2126 + outG * 0.7152 + outB * 0.0722;
        outR = lum + (outR - lum) * satScale;
        outG = lum + (outG - lum) * satScale;
        outB = lum + (outB - lum) * satScale;
      }

      if (outR < 0) outR = 0;
      else if (outR > 1) outR = 1;
      if (outG < 0) outG = 0;
      else if (outG > 1) outG = 1;
      if (outB < 0) outB = 0;
      else if (outB > 1) outB = 1;

      if (grainActive) {
        const nx = Math.floor(u * cell);
        const n0 = hash2D(nx, ny) - 0.5;
        const n1 = chroma > 0 ? n0 * (1 - chroma) + (hash2D(nx + 97, ny + 53) - 0.5) * chroma : n0;
        const n2 = chroma > 0 ? n0 * (1 - chroma) + (hash2D(nx + 31, ny + 17) - 0.5) * chroma : n0;
        outR += n0 * grainAmount;
        outG += n1 * grainAmount;
        outB += n2 * grainAmount;
      }

      let vig = 1;
      if (vigFactor > 0) {
        const r2 = (((u - 0.5) * (u - 0.5)) + dv2) * 1.5;
        vig = 1 - vigFactor * (r2 < 0 ? 0 : r2 > 1 ? 1 : r2);
      }

      const rByte = Math.round(clamp(outR * vig) * 255);
      const gByte = Math.round(clamp(outG * vig) * 255);
      const bByte = Math.round(clamp(outB * vig) * 255);

      outRgb[idx] = rByte;
      outRgb[idx + 1] = gByte;
      outRgb[idx + 2] = bByte;
    }

    if ((y & 63) === 63) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  return outRgb;
}

async function runDevelopSingle({ image, film = 'kodak_portra_400', paper = null, maxEdge = 2048 }) {
  const catalog = loadCatalogSync();
  const stocks = Array.isArray(catalog?.stocks) ? catalog.stocks : [];
  const filmId = film && film !== 'none' ? film : 'kodak_portra_400';
  const stockInfo = stocks.find((s) => s.id === filmId && s.stage === 'filming');
  if (!stockInfo) {
    throw new Error(`未找到胶片配置: ${filmId}`);
  }

  const resolvedPaper = resolveDefaultPaper(catalog, filmId, paper);
  const clampedEdge = Math.min(2048, Math.max(512, parseInt(maxEdge, 10) || 2048));

  const srcBuf = decodeBase64ToBuffer(image);
  const { data: rawPixels, info } = await sharp(srcBuf)
    .rotate()
    .resize(clampedEdge, clampedEdge, { fit: 'inside', withoutEnlargement: true })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const width = info.width;
  const height = info.height;
  const n = width * height;
  const floatRGB = new Float32Array(n * 3);
  for (let i = 0; i < floatRGB.length; i++) {
    floatRGB[i] = SRGB_TO_LINEAR[rawPixels[i]];
  }

  const isPositive = stockInfo.type === 'positive' || resolvedPaper === 'none';
  conditionLinearScene(floatRGB, width, height, {
    colorSpace: 'sRGB',
    isRaw: false,
    metering: SPEKTRA_UI_DEFAULTS.metering || 'auto',
    exposureEV: Number(SPEKTRA_UI_DEFAULTS.darkroomExposure ?? 0),
    highlightProtect: Number(SPEKTRA_UI_DEFAULTS.highlightProtect ?? 35),
    shadowLift: Number(SPEKTRA_UI_DEFAULTS.shadowLift ?? 0),
    isPositive
  });

  const uiParams = {
    ...SPEKTRA_UI_DEFAULTS,
    film: filmId,
    paper: resolvedPaper,
    exportMaxEdge: clampedEdge,
    border: false,
    dateOn: false
  };

  const engineParams = buildEngineParams(uiParams, width, height, stockInfo, {
    sourceColorSpace: 'sRGB',
    sourceEncoded: false,
    origLongEdge: Math.max(width, height)
  });

  const lut = getOrBuildLUT(filmId, resolvedPaper, engineParams);
  const outRgb = await renderSpectralCloudFast({
    floatRGB,
    width,
    height,
    params: engineParams,
    lut
  });

  const jpegBuf = await sharp(outRgb, {
    raw: { width, height, channels: 3 }
  })
    .jpeg({ quality: 92, mozjpeg: false })
    .toBuffer();

  const shortName = FILM_NAME_ZH_FALLBACK[filmId] || stockInfo.name.replace(/^(Kodak |Fujifilm |Ilford )/, '').replace('Professional ', '');
  return {
    image: `data:image/jpeg;base64,${jpegBuf.toString('base64')}`,
    width,
    height,
    renderedMaxEdge: Math.max(width, height),
    film: filmId,
    paper: resolvedPaper,
    filmLabel: `🎞️ ${shortName}`,
    engine: 'cloud-spectral'
  };
}

export function developSpektraCloud(options) {
  const next = spektraQueue.then(() => runDevelopSingle(options));
  spektraQueue = next.catch(() => {});
  return next;
}
