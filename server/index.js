import express from 'express';
import cors from 'cors';
import crypto from 'crypto';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import ExifReader from 'exifreader';
import piexif from 'piexifjs';
import sharp from 'sharp';
import { developSpektraCloud } from './spektraCloud.js';

sharp.cache(false);
sharp.concurrency(1);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load environment variables
dotenv.config();
// Fallback if started from parent/root folder
if (!process.env.DASHSCOPE_API_KEY) {
  dotenv.config({ path: path.join(__dirname, '.env') });
}

process.on('unhandledRejection', (reason) => {
  console.error('[Process] Unhandled Rejection:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[Process] Uncaught Exception:', err);
});

const app = express();
const port = process.env.PORT || 5001;

// Enable CORS for all origins and increase body size limit for base64 image uploads
app.use(cors());
app.use((req, res, next) => {
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  next();
});
app.use(express.json({ limit: '50mb' }));

// Serve static frontend assets from parent directory (for single-server deployments)
app.use(express.static(path.join(__dirname, '../dist')));

// Helper: Poll DashScope async task until completion
async function pollDashScopeTask(taskId, maxAttempts = 30) {
  const apiKey = process.env.DASHSCOPE_API_KEY;
  const url = `https://dashscope.aliyuncs.com/api/v1/tasks/${taskId}`;

  // Poll up to maxAttempts times (default 30 * 1.5s = 45 seconds total)
  for (let i = 0; i < maxAttempts; i++) {
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${apiKey}`
      }
    });

    if (!response.ok) {
      throw new Error(`Polling task ${taskId} failed: status ${response.status}`);
    }

    const data = await response.json();
    const status = data.output?.task_status;

    if (status === 'SUCCEEDED') {
      const results = data.output?.results;
      const imageUrl = (results && results[0]?.url) || data.output?.image_url;
      if (!imageUrl) throw new Error('Task succeeded but no output image URL was returned.');
      return imageUrl;
    }

    if (status === 'FAILED') {
      throw new Error(`AI generation task failed: ${data.output?.message || 'unknown error'}`);
    }

    // Wait 1.5 seconds
    await new Promise(resolve => setTimeout(resolve, 1500));
  }

  throw new Error('AI generation task timed out.');
}

// Helper: Calculate Doubao Seedream 5.0 output size (>= 3,686,400 px, multiple of 16, safe ratio [0.25, 4.0])
function calculateSeedreamSize(width, height) {
  let w = parseInt(width, 10);
  let h = parseInt(height, 10);
  if (isNaN(w) || isNaN(h) || w <= 0 || h <= 0) {
    return '2048x2048';
  }
  const ratio = Math.min(4.0, Math.max(0.25, w / h));
  const minPixels = 3686400; // Required minimum pixels for Seedream 5.0

  const targetW = Math.sqrt(minPixels * ratio);
  const targetH = targetW / ratio;

  w = Math.max(256, Math.round(targetW / 16) * 16);
  h = Math.max(256, Math.round(targetH / 16) * 16);

  while (w * h < minPixels) {
    if (ratio > 1) {
      w += 16;
    } else {
      h += 16;
    }
  }
  return `${w}x${h}`;
}

// Helper: Fetch remote image URL and convert to Base64
async function convertUrlToBase64(imageUrl, fallbackMime = 'image/jpeg') {
  const response = await fetch(imageUrl);
  if (!response.ok) throw new Error(`Failed to fetch output image: ${response.status}`);
  const arrayBuffer = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  const rawType = response.headers.get('content-type') || '';
  const mimeType = rawType.startsWith('image/') ? rawType : fallbackMime;
  return `data:${mimeType};base64,${buffer.toString('base64')}`;
}

// Helper: Ensure base64 string is a valid data URI for Wanx models
function ensureDataUri(base64Image) {
  if (base64Image.startsWith('data:')) {
    return base64Image;
  }
  return `data:image/jpeg;base64,${base64Image}`;
}

// Helper: Extract Date, Time, Location, Device from EXIF data (supports Base64 images)
function extractExif(imageBase64) {
  if (!imageBase64) return null;
  try {
    const base64Data = imageBase64.replace(/^data:image\/\w+;base64,/, "");
    const buffer = Buffer.from(base64Data, 'base64');
    const tags = ExifReader.load(buffer);
    
    // Date/Time
    const dateTime = tags['DateTimeOriginal'] ? tags['DateTimeOriginal'].description : (tags['DateTime'] ? tags['DateTime'].description : null);
    
    // GPS Coordinates
    let gps = null;
    if (tags['GPSLatitude'] && tags['GPSLongitude']) {
      const lat = tags['GPSLatitude'].description;
      const lon = tags['GPSLongitude'].description;
      const latRef = tags['GPSLatitudeRef'] ? tags['GPSLatitudeRef'].description : '';
      const lonRef = tags['GPSLongitudeRef'] ? tags['GPSLongitudeRef'].description : '';
      gps = {
        lat,
        lon,
        latRef,
        lonRef
      };
    }
    
    // Device/Camera model
    const device = tags['Model'] ? tags['Model'].description : (tags['Make'] ? tags['Make'].description : null);

    return {
      dateTime,
      gps,
      device
    };
  } catch (err) {
    return null;
  }
}

// Helper: Copy EXIF headers from original image to styled image, adding custom style/model/brand tag markers.
// Uses sharp to convert PNG to JPEG before EXIF injection (piexifjs only supports JPEG).
async function copyAndModifyExif(originalBase64, styledBase64, styleName, modelName) {
  try {
    const styledClean = styledBase64.replace(/^data:image\/\w+;base64,/, "");
    let styledBuffer = Buffer.from(styledClean, 'base64');

    // Use sharp to force-convert to JPEG (handles PNG, WebP, etc.)
    styledBuffer = await sharp(styledBuffer)
      .jpeg({ quality: 95 })
      .toBuffer();
    console.log(`[EXIF] Converted styled image to JPEG (${styledBuffer.length} bytes)`);

    // Convert to binary string for piexifjs
    const styledBinary = styledBuffer.toString('binary');

    // Verify JPEG signature
    if (styledBinary.charCodeAt(0) !== 0xFF || styledBinary.charCodeAt(1) !== 0xD8) {
      console.log('[EXIF] sharp output is not JPEG — skipping EXIF injection.');
      return `data:image/jpeg;base64,${styledBuffer.toString('base64')}`;
    }

    // 1. Try raw APP1 segment extraction first (100% lossless copy of GPS, camera, dates)
    let rawApp1 = null;
    try {
      const originalClean = originalBase64.replace(/^data:image\/\w+;base64,/, "");
      const originalBinary = Buffer.from(originalClean, 'base64').toString('binary');
      if (originalBinary.charCodeAt(0) === 0xFF && originalBinary.charCodeAt(1) === 0xD8) {
        let offset = 2;
        while (offset < originalBinary.length) {
          const marker = (originalBinary.charCodeAt(offset) << 8) | originalBinary.charCodeAt(offset + 1);
          if ((marker & 0xFF00) !== 0xFF00) break;
          const length = (originalBinary.charCodeAt(offset + 2) << 8) | originalBinary.charCodeAt(offset + 3);
          if (marker === 0xFFE1) {
            if (originalBinary.slice(offset + 4, offset + 10) === 'Exif\x00\x00') {
              rawApp1 = originalBinary.slice(offset + 4, offset + 2 + length);
              break;
            }
          }
          offset += 2 + length;
        }
      }
    } catch (e) {
      console.warn('[EXIF Server] Raw APP1 extract error:', e.message);
    }

    if (rawApp1) {
      try {
        let rawObj = piexif.load(rawApp1);
        rawObj["0th"] = rawObj["0th"] || {};
        rawObj["0th"][piexif.ImageIFD.Orientation] = 1; // CRITICAL: Reset orientation to normal (1) so viewers do not rotate AI generated image upside down
        rawObj["0th"][piexif.ImageIFD.Software] = "Shantie AI - Photo to Copywriter";
        delete rawObj["thumbnail"];
        const dumped = piexif.dump(rawObj);
        const newBinary = piexif.insert(dumped, styledBinary);
        const newBase64 = Buffer.from(newBinary, 'binary').toString('base64');
        console.log('[EXIF] ✅ Successfully injected RAW EXIF (Orientation: 1) into styled JPEG');
        return `data:image/jpeg;base64,${newBase64}`;
      } catch (insertErr) {
        console.warn('[EXIF Server] Raw insert failed, trying piexif.load/dump fallback:', insertErr.message);
      }
    }

    // 2. Fallback: Load and dump EXIF via piexif
    let exifObj = { "0th": {}, "Exif": {}, "GPS": {}, "1st": {}, "thumbnail": null };
    try {
      const originalClean = originalBase64.replace(/^data:image\/\w+;base64,/, "");
      const originalBinary = Buffer.from(originalClean, 'base64').toString('binary');
      exifObj = piexif.load(originalBinary);
    } catch (e) {
      console.log('[EXIF] No original EXIF to copy, creating default.');
    }

    // Convert style names to English ASCII to prevent unicode serialization issues in some EXIF readers
    const styleLabelMap = {
      'clay': 'Claymation',
      'japanese-film': 'Japanese Retro Film',
      'polaroid': 'Polaroid',
      'cartoon': 'Ghibli Anime',
      'oriental-tale': 'Oriental Tale',
      'baimiao': 'Traditional Baimiao',
      'qianjiang': 'Qianjiang Landscape',
      'mogu': 'Boneless Painting (Mogu)',
      'outpaint': 'AI Generative Outpaint',
      'remove_clutter': 'AI Clutter Removal',
      'remove_mask': 'AI Brush Erase',
      'blur_background': 'AI Background Bokeh',
      'blur_foreground': 'AI Foreground Blur',
      'custom_edit': 'AI Magic Prompt Edit',
      'ai_poster': 'AI Magazine Poster'
    };
    const styleLabelEn =
      styleLabelMap[styleName] ||
      (String(styleName || '').startsWith('spektra_')
        ? `SpektraLab Film (${String(styleName).slice(8)})`
        : 'Oriental Art');

    // Write custom tags/markers in English ASCII
    exifObj["0th"] = exifObj["0th"] || {};
    exifObj["0th"][piexif.ImageIFD.Orientation] = 1; // CRITICAL: Reset orientation to 1
    exifObj["0th"][piexif.ImageIFD.Software] = "Shantie AI - Photo to Copywriter";
    delete exifObj["thumbnail"];
    
    const commentText = `Style: ${styleLabelEn}, Model: ${modelName}, Software: ShantieAI`;
    exifObj["Exif"] = exifObj["Exif"] || {};
    exifObj["Exif"][piexif.ExifIFD.UserComment] = commentText;

    // Dump and insert into styled image
    const exifBytes = piexif.dump(exifObj);
    const newBinary = piexif.insert(exifBytes, styledBinary);

    // Convert back to Base64
    const newBase64 = Buffer.from(newBinary, 'binary').toString('base64');
    console.log('[EXIF] ✅ Successfully injected EXIF into styled JPEG');
    
    return `data:image/jpeg;base64,${newBase64}`;
  } catch (err) {
    console.error('[EXIF Write] Failed to copy EXIF:', err.message);
    return styledBase64;
  }
}

// Helper: Fetch real nearby POIs (stores, cafes, restaurants, scenic spots, stations) via Map APIs
async function fetchNearbyPOIs(lat, lon) {
  if (!lat || !lon) return [];
  const latNum = parseFloat(lat);
  const lonNum = parseFloat(lon);
  if (isNaN(latNum) || isNaN(lonNum)) return [];

  const amapKey = process.env.AMAP_KEY;
  const tencentKey = process.env.TENCENT_MAP_KEY;

  // 1. Try Amap (高德地图) if key configured
  if (amapKey) {
    try {
      const url = `https://restapi.amap.com/v3/geocode/regeo?key=${amapKey}&location=${lonNum},${latNum}&extensions=all&radius=2000&poitype=050000|060000|100000|110000|190000`;
      const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (res.ok) {
        const data = await res.json();
        if (data.status === '1' && data.regeocode?.pois?.length > 0) {
          return data.regeocode.pois.slice(0, 8).map(p => ({
            name: p.name,
            type: p.type,
            address: p.address || p.name,
            distance: p.distance ? `${p.distance}米` : ''
          }));
        }
      }
    } catch (e) {
      console.warn('[POI Amap] Failed:', e.message);
    }
  }

  // 2. Try Tencent Map (腾讯地图) if key configured
  if (tencentKey) {
    try {
      const url = `https://apis.map.qq.com/ws/geocoder/v1/?location=${latNum},${lonNum}&get_poi=1&poi_options=radius=2000;policy=2&key=${tencentKey}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (res.ok) {
        const data = await res.json();
        if (data.status === 0 && data.result?.pois?.length > 0) {
          return data.result.pois.slice(0, 8).map(p => ({
            name: p.title,
            type: p.category,
            address: p.address || p.title,
            distance: p._distance ? `${p._distance}米` : ''
          }));
        }
      }
    } catch (e) {
      console.warn('[POI Tencent] Failed:', e.message);
    }
  }

  return [];
}

// Helper: Reverse geocode GPS coordinates to a friendly Chinese location/address string
async function reverseGeocodeLocation(lat, lon) {
  if (!lat || !lon) return null;
  const latNum = parseFloat(lat);
  const lonNum = parseFloat(lon);
  if (isNaN(latNum) || isNaN(lonNum)) return null;

  try {
    const bdcPromise = fetch(`https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${latNum}&longitude=${lonNum}&localityLanguage=zh`, { signal: AbortSignal.timeout(3000) })
      .then(r => r.ok ? r.json() : null).catch(() => null);
    const osmPromise = fetch(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${latNum}&lon=${lonNum}&zoom=18&addressdetails=1&accept-language=zh-CN,zh;q=0.9`, { 
      headers: { 'User-Agent': 'ShantieAI/1.0' },
      signal: AbortSignal.timeout(3000)
    }).then(r => r.ok ? r.json() : null).catch(() => null);

    const [bdcData, osmData] = await Promise.all([bdcPromise, osmPromise]);

    let province = '';
    let city = '';
    let district = '';
    let detail = '';

    if (bdcData) {
      province = bdcData.principalSubdivision || '';
      city = bdcData.city || '';
      district = bdcData.locality || '';
    }

    if (osmData && osmData.address) {
      const a = osmData.address;
      if (!province) province = a.province || a.state || '';
      if (!city) city = a.city || a.county || '';
      if (!district || district === city) district = a.district || a.suburb || a.county || a.town || a.village || '';
      detail = a.attraction || a.tourism || a.leisure || a.road || '';
    }

    const parts = [];
    if (province) parts.push(province);
    if (city && !parts.includes(city)) parts.push(city);
    if (district && !parts.includes(district) && district !== city) parts.push(district);
    if (detail && !parts.includes(detail) && detail !== district && detail !== city) parts.push(detail);

    const full = parts.join('');
    return full || (osmData ? osmData.display_name : null);
  } catch (e) {
    return null;
  }
}

// In-memory LRU cache & downscaler for Qwen-VL image analysis (cuts Vision Tokens by ~65-80%)
const VL_ANALYSIS_CACHE = new Map();
const VL_CACHE_MAX_ITEMS = 128;
const VL_CACHE_TTL_MS = 6 * 3600 * 1000;

async function prepareVisionDataUri(imageBase64, maxSide = 768) {
  const rawB64 = imageBase64.includes(',') ? imageBase64.split(',')[1] : imageBase64;
  try {
    const inputBuf = Buffer.from(rawB64, 'base64');
    const resizedBuf = await sharp(inputBuf)
      .rotate()
      .resize({ width: maxSide, height: maxSide, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 75, mozjpeg: true })
      .toBuffer();
    return `data:image/jpeg;base64,${resizedBuf.toString('base64')}`;
  } catch (err) {
    console.warn('[VL Resize] Fallback to original image:', err.message);
    return imageBase64.startsWith('data:') ? imageBase64 : `data:image/jpeg;base64,${imageBase64}`;
  }
}

// Helper: Analyze image content, text, people, and atmosphere using Volcano Ark Vision (primary) or Qwen-VL (fallback)
async function analyzeImageMultimodal(imageBase64, dashscopeApiKey, volcApiKey) {
  if (!imageBase64 || (!dashscopeApiKey && !volcApiKey)) return null;
  try {
    const imgHash = crypto.createHash('sha256').update(imageBase64).digest('hex').slice(0, 24);
    const cached = VL_ANALYSIS_CACHE.get(imgHash);
    if (cached && (Date.now() - cached.ts) < VL_CACHE_TTL_MS) {
      return cached.desc;
    }

    const dataUri = await prepareVisionDataUri(imageBase64, 512);
    const vlPrompt = '观察此图用于写小红书文案，120字内直接概括（无引言）：1)可见店名/招牌/品牌文字 2)主体菜品/物品与细节 3)环境风格氛围 4)人物状态与亮点。';

    // 1. Primary: Volcano Ark Multimodal Vision
    if (volcApiKey) {
      const volcVisionModels = [
        'doubao-seed-2-1-turbo-260628',
        'doubao-seed-2-1-pro-260628'
      ];
      for (const modelName of volcVisionModels) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 20000);
        try {
          const response = await fetch('https://ark.cn-beijing.volces.com/api/v3/chat/completions', {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${volcApiKey}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              model: modelName,
              max_tokens: 260,
              thinking: { type: 'disabled' },
              messages: [
                {
                  role: 'user',
                  content: [
                    { type: 'text', text: vlPrompt },
                    { type: 'image_url', image_url: { url: dataUri } }
                  ]
                }
              ]
            }),
            signal: controller.signal
          });
          clearTimeout(timeoutId);

          if (!response.ok) {
            const errText = await response.text();
            console.warn(`[VL Analysis] Volcano ${modelName} failed:`, response.status, errText);
            continue;
          }

          const resData = await response.json();
          const description = resData.choices?.[0]?.message?.content?.trim();
          if (description) {
            if (VL_ANALYSIS_CACHE.size >= VL_CACHE_MAX_ITEMS) {
              const firstKey = VL_ANALYSIS_CACHE.keys().next().value;
              VL_ANALYSIS_CACHE.delete(firstKey);
            }
            VL_ANALYSIS_CACHE.set(imgHash, { ts: Date.now(), desc: description });
            console.log(`[VL Analysis] (${modelName}) Image analysis results:`, description);
            return description;
          }
        } catch (innerErr) {
          clearTimeout(timeoutId);
          console.warn(`[VL Analysis] Volcano ${modelName} error:`, innerErr.message);
        }
      }
    }

    // 2. Fallback: DashScope Qwen-VL
    if (dashscopeApiKey) {
      const primaryVlModel = (process.env.DASHSCOPE_VL_MODEL || 'qwen-vl-flash').trim();
      const modelsToTry = primaryVlModel === 'qwen-vl-plus' ? ['qwen-vl-plus'] : [primaryVlModel, 'qwen-vl-plus'];

      for (const modelName of modelsToTry) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 6000);
        try {
          const response = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${dashscopeApiKey}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              model: modelName,
              max_tokens: 240,
              enable_thinking: false,
              messages: [
                {
                  role: 'user',
                  content: [
                    { type: 'text', text: vlPrompt },
                    { type: 'image_url', image_url: { url: dataUri } }
                  ]
                }
              ]
            }),
            signal: controller.signal
          });
          clearTimeout(timeoutId);

          if (!response.ok) {
            const errText = await response.text();
            console.warn(`[VL Analysis] ${modelName} failed:`, response.status, errText);
            continue;
          }

          const resData = await response.json();
          const description = resData.choices?.[0]?.message?.content?.trim();
          if (description) {
            if (VL_ANALYSIS_CACHE.size >= VL_CACHE_MAX_ITEMS) {
              const firstKey = VL_ANALYSIS_CACHE.keys().next().value;
              VL_ANALYSIS_CACHE.delete(firstKey);
            }
            VL_ANALYSIS_CACHE.set(imgHash, { ts: Date.now(), desc: description });
            console.log(`[VL Analysis] (${modelName}) Image analysis results:`, description);
            return description;
          }
        } catch (innerErr) {
          clearTimeout(timeoutId);
          console.warn(`[VL Analysis] ${modelName} error:`, innerErr.message);
        }
      }
    }
    return null;
  } catch (err) {
    console.warn('[VL Analysis] error:', err.message);
    return null;
  }
}

function createHttpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

// AI Style Transfer Executor (shared by /api/ai/style-transfer and /api/jobs)
async function executeStyleTransfer(body) {
  const { image, style = 'cartoon', width, height } = body || {};
  if (!image) {
    throw createHttpError(400, 'Image base64 data is required.');
  }

  const exifData = extractExif(image);
  const imageDataUri = ensureDataUri(image);
  const volcApiKey = process.env.VOLC_API_KEY;
  const dashscopeApiKey = process.env.DASHSCOPE_API_KEY;

  if (!volcApiKey && !dashscopeApiKey) {
    throw createHttpError(500, '服务器未配置 VOLC_API_KEY 或 DASHSCOPE_API_KEY，请联系管理员。');
  }

  // ===== Primary: Volcano Ark Doubao-Seedream (highest quality style transfer) =====
  let volcStyleError = null;
  if (volcApiKey) {
    console.log(`[StyleTransfer] 使用 Volcano Ark (Doubao Seedream), style=${style}, original width=${width}, height=${height}`);
    
    let size = calculateSeedreamSize(width, height);
    console.log(`[StyleTransfer] Calculated aspect-ratio size for Seedream: ${size}`);

    let prompt = '将参考图转换成极其精美的吉卜力动画风格，宫崎骏工作室手绘画画风，温暖治愈的水彩线条，梦幻柔和的动漫光影，明亮清新的色彩，高清原画品质';
    if (style === 'clay') {
      prompt = '将参考图中的人物和场景重新渲染成精美的3D泥塑黏土风格，保留参考图中的人物主体和构图布局，黏土橡皮泥材质，温润反光表面，明亮温暖的色彩，3d clay illustration';
    } else if (style === 'japanese-film') {
      prompt = '将参考图重新渲染成经典的日式复古胶片风，柔和自然的色调，清冷干净的画面，微弱的胶片颗粒感，色彩饱和度适中，温暖怀旧，富士胶片质感，高清原画品质，Japanese retro film style, soft and warm vintage colors, natural lighting, analog film grain, high quality';
    } else if (style === 'polaroid') {
      prompt = '将参考图重新渲染成经典的宝利来拍立得相机照片风格，1:1正方形构图，复古怀旧色调，画面四周带有拍立得经典的标志性宽大白色实体卡纸相框边框（底部相框较宽），富士胶片质感，温暖复古，Classic Polaroid photo with a signature white border frame, 1:1 square crop, vintage analog film look';
      size = '2048x2048';
    } else if (style === 'oriental-tale') {
      prompt = '将参考图重新渲染为东方故事艺术插画风格，建筑插画，温暖质朴的象牙白宣纸底色质感，保留原图建筑的主体特征与色彩倾向但调整为朱砂红、石青蓝等东方典雅传统色调，画面具有大面积优雅留白与呼吸感，原本硬朗的现代建筑被温润典雅的暖色调包裹，富有诗意与东方故事意境，东方美学建筑插画，高清细腻原画品质';
    } else if (style === 'baimiao') {
      prompt = '将参考图转换成极其纯粹的中国传统白描画风格，建筑白描线条艺术，纯净宣纸白底，纯黑墨线勾勒，极简工笔白描，只用最简洁洗练的线条勾勒轮廓与结构，无阴影，无色彩，大量素雅留白，线条具有书法般顿挫起伏的韵律感与骨力，轻重顿挫，减到极致更耐看的极简东方线条美学，高清原画品质';
    } else if (style === 'qianjiang') {
      prompt = '将参考图重新渲染为典雅的中国传统浅绛山水画风格，文人水墨山水画，以水墨线条为骨架，淡雅设色，主色调为古朴赭石、淡花青与清润淡墨，山水林木清秀淡泊，大面积留白与气韵流动，文人画中最雅致的一支，宁静致远，绢本古风质感，高清艺术原画品质';
    } else if (style === 'mogu') {
      prompt = '将参考图重新渲染为中国传统没骨画风格（没骨彩墨），不用粗重墨线勾勒，直接用色彩与水分自然渲染成形，轮廓温润柔和，如同透过晨雾看到的城市与风景，色调清润淡雅，彩墨交融晕染，画面朦胧唯美，充满江南水乡般的诗意与呼吸感，中国画中最温柔细腻的技法，高清原画品质';
    }

    try {
      const seedreamRes = await callSeedreamImageEdit(volcApiKey, {
        prompt,
        images: [imageDataUri],
        size
      });
      console.log(`[StyleTransfer] ✅ Seedream (${seedreamRes.model}) 生成成功`);
      const finalBase64 = await copyAndModifyExif(image, seedreamRes.base64, style, seedreamRes.model);
      return { image: finalBase64, model: seedreamRes.model, exif: exifData };
    } catch (err) {
      volcStyleError = err;
      console.error(`[StyleTransfer] ❌ Seedream API 调用失败: ${err.message}`);
      if (!dashscopeApiKey) {
        throw new Error(`Seedream 风格化失败: ${err.message}`);
      }
      console.warn('[StyleTransfer] ⚠️ Seedream 失败，尝试降级使用 DashScope 万相模型');
    }
  }

  // ===== Fallback: DashScope (Wanx) — only if Volcano is not configured or failed =====
  if (!dashscopeApiKey) {
    throw new Error('所有图像生成服务均不可用，请联系管理员配置 API Key。');
  }

  console.log(`[StyleTransfer] 使用备用引擎 DashScope (Wanx), style=${style}`);
  const imageeditUrl = 'https://dashscope.aliyuncs.com/api/v1/services/aigc/image2image/image-synthesis';
  const reprintUrl = 'https://dashscope.aliyuncs.com/api/v1/services/aigc/image-generation/generation';
  
  let dashscopePrompt = '转换成吉卜力动画风格，宫崎骏工作室风格，柔和水彩质感，温暖明亮的色调，细腻的手绘线条，梦幻唯美的动漫画风';
  if (style === 'clay') {
    dashscopePrompt = '重新渲染成软萌可爱的3D泥塑黏土人偶玩具风格，黏土橡皮泥材质，温润反光表面，明亮清新的色彩，纯色背景，3d clay illustration';
  } else if (style === 'japanese-film') {
    dashscopePrompt = '重新渲染成经典的日式复古胶片风，柔和自然的色调，清冷干净的画面，微弱的胶片颗粒感，色彩饱和度适中，温暖怀旧，富士胶片质感，高清原画品质，Japanese retro film style, soft and warm vintage colors, natural lighting, analog film grain, high quality';
  } else if (style === 'polaroid') {
    dashscopePrompt = '重新渲染成经典的宝利来拍立得相机照片风格，1:1正方形构图，复古怀旧色调，画面四周带有拍立得经典的标志性宽大白色实体卡纸相框边框（底部相框较宽），富士胶片质感，温暖复古，Classic Polaroid photo with a signature white border frame, 1:1 square crop, vintage analog film look';
  } else if (style === 'oriental-tale') {
    dashscopePrompt = '东方故事风格建筑插画，暖象牙白纸张底色，保留建筑特征，朱砂红、石青蓝等典雅东方色调，大量留白，硬朗建筑包裹温润诗意暖色调，东方传统国风美学，高清插画';
  } else if (style === 'baimiao') {
    dashscopePrompt = '中国传统工笔白描建筑画风，极简纯黑墨线，纯白宣纸底色，无阴影无色彩，大量留白，书法韵律线条，轻重顿挫，极简东方线条艺术，高清';
  } else if (style === 'qianjiang') {
    dashscopePrompt = '中国传统浅绛山水画风格，水墨为骨，淡雅设色，赭石、花青、淡墨，清秀淡泊，文人画气韵，宁静致远，绢本水墨晕染，高清国风山水';
  } else if (style === 'mogu') {
    dashscopePrompt = '中国传统没骨画风格，不用墨线勾勒，直接用色彩与水墨渲染成形，轮廓柔和朦胧，如晨雾中的景致，温柔淡雅彩墨晕染，诗意东方美学，高清原画';
  }

  let payload = {
    model: 'wanx2.1-imageedit',
    input: {
      base_image_url: imageDataUri,
      function: 'stylization_all',
      prompt: dashscopePrompt
    },
    parameters: {
      n: 1
    }
  };

  console.log(`[StyleTransfer] 尝试 wanx2.1-imageedit (stylization_all)...`);
  let taskResponse = await fetch(imageeditUrl, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${dashscopeApiKey}`,
      'Content-Type': 'application/json',
      'X-DashScope-Async': 'enable'
    },
    body: JSON.stringify(payload)
  });

  if (!taskResponse.ok) {
    const errText = await taskResponse.text();
    console.warn(`[StyleTransfer] wanx2.1-imageedit failed: ${errText}. Trying wanx-style-repaint-v1 (3D童话)...`);
    
    payload = {
      model: 'wanx-style-repaint-v1',
      input: {
        image_url: imageDataUri,
        style_index: 1 // 1: 3D童话
      }
    };

    taskResponse = await fetch(reprintUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${dashscopeApiKey}`,
        'Content-Type': 'application/json',
        'X-DashScope-Async': 'enable'
      },
      body: JSON.stringify(payload)
    });
  }

  if (!taskResponse.ok) {
    const errText = await taskResponse.text();
    console.warn(`[StyleTransfer] wanx-style-repaint-v1 3D童话 failed: ${errText}. Trying style_index 7 (炫彩卡通)...`);
    payload = {
      model: 'wanx-style-repaint-v1',
      input: {
        image_url: imageDataUri,
        style_index: 7 // 7: 炫彩卡通
      }
    };

    taskResponse = await fetch(reprintUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${dashscopeApiKey}`,
        'Content-Type': 'application/json',
        'X-DashScope-Async': 'enable'
      },
      body: JSON.stringify(payload)
    });
  }

  if (!taskResponse.ok) {
    const errText = await taskResponse.text();
    if (taskResponse.status === 401 && volcStyleError) {
      throw volcStyleError;
    }
    throw new Error(`所有风格化引擎均失败: ${taskResponse.status} - ${errText}`);
  }

  const taskData = await taskResponse.json();
  const taskId = taskData.output?.task_id || taskData.task_id || taskData.id;
  if (!taskId) throw new Error(`No task ID returned. Response: ${JSON.stringify(taskData)}`);

  // Poll for result
  const resultUrl = await pollDashScopeTask(taskId);
  // Convert output image back to base64
  const resultBase64 = await convertUrlToBase64(resultUrl);
  const finalBase64 = await copyAndModifyExif(image, resultBase64, style, 'dashscope-wanx');

  return { image: finalBase64, model: 'dashscope-wanx', exif: exifData };
}

// AI Style Transfer (Ghibli, Claymation, Retro Film using Doubao model via Volcano Ark)
app.post('/api/ai/style-transfer', async (req, res) => {
  try {
    const result = await executeStyleTransfer(req.body);
    res.json(result);
  } catch (error) {
    console.error('[StyleTransfer] ❌ Error:', error);
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : `风格化失败: ${error.message}` });
  }
});

/**
 * Helper to call Volcano Engine (Ark) Chat Completions with automatic model fallback.
 * Uses deepseek-v4-flash-ga-260731 by default, falling back to doubao-seed-2-1-turbo-260628 and doubao-seed-2-1-pro-260628.
 */
async function callVolcanoChat(apiKey, messages, options = {}) {
  const envModel = process.env.VOLC_CHAT_MODEL;
  const defaultModels = [
    'deepseek-v4-flash-ga-260731',
    'doubao-seed-2-1-turbo-260628',
    'doubao-seed-2-1-pro-260628'
  ];
  const candidateModels = envModel
    ? [envModel, ...defaultModels.filter(m => m !== envModel)]
    : defaultModels;

  let lastError = null;

  for (const model of candidateModels) {
    try {
      console.log(`[Volcano Chat] Requesting model: ${model}...`);
      const response = await fetch('https://ark.cn-beijing.volces.com/api/v3/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          model,
          messages,
          ...options
        })
      });

      if (!response.ok) {
        const errText = await response.text();
        throw new Error(`HTTP ${response.status}: ${errText}`);
      }

      const data = await response.json();
      const content = data.choices?.[0]?.message?.content?.trim();
      if (!content) {
        throw new Error('Empty response content from model');
      }

      console.log(`[Volcano Chat] Model ${model} succeeded (${content.length} chars).`);
      return content;
    } catch (err) {
      console.warn(`[Volcano Chat] Model ${model} failed: ${err.message}. Trying next candidate...`);
      lastError = err;
    }
  }

  throw new Error(`All Volcano chat models failed. Last error: ${lastError?.message}`);
}

/**
 * Helper to parse JSON from AI model response cleanly, handling markdown code blocks and wrapping text.
 */
function parseModelJson(rawText) {
  if (!rawText) throw new Error('Cannot parse empty text as JSON');
  let cleaned = rawText.trim();
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?\s*\n?/, '').replace(/\n?```\s*$/, '').trim();
  }
  try {
    return JSON.parse(cleaned);
  } catch (err) {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      const extracted = cleaned.substring(firstBrace, lastBrace + 1);
      return JSON.parse(extracted);
    }
    throw err;
  }
}

// AI Copywriting Executor (shared by /api/ai/generate-copy and /api/jobs)
async function executeGenerateCopy(body) {
  const { style = '探店', customTopic = '', keywords = '', images = [], originalImages = [], exifList = [], visualDescriptions = '' } = body || {};

  const volcKey = process.env.VOLC_API_KEY;
  const dashscopeApiKey = process.env.DASHSCOPE_API_KEY;
  if (!volcKey) {
    throw createHttpError(500, 'Volcano Ark Key is not configured on the server.');
  }

  // 1. Parse EXIF information (prioritize frontend pre-extracted exifList, then parse originalImages/images)
  let parsedExifs = [];
  if (Array.isArray(exifList) && exifList.length > 0) {
    parsedExifs = exifList.filter(item => item && (item.dateTime || item.gps || item.device));
  }
  if (parsedExifs.length === 0) {
    const exifSource = originalImages.length > 0 ? originalImages : images;
    if (exifSource && exifSource.length > 0) {
      for (const img of exifSource) {
        const info = extractExif(img);
        if (info && (info.dateTime || info.gps || info.device)) {
          parsedExifs.push(info);
        }
      }
    }
  }

  // 2. Reverse geocode all GPS coordinates to readable Chinese addresses & query nearby POIs
  let primaryLocation = '';
  let primaryDateTime = '';
  let primaryDevice = '';
  let primaryGPS = null;
  let nearbyPOIs = [];

  if (parsedExifs.length > 0) {
    for (const item of parsedExifs) {
      if (!primaryDateTime && item.dateTime) primaryDateTime = item.dateTime;
      if (!primaryDevice && item.device) primaryDevice = item.device;
      if (!primaryGPS && item.gps) {
        primaryGPS = item.gps;
        const addr = await reverseGeocodeLocation(item.gps.lat, item.gps.lon);
        if (addr) {
          primaryLocation = addr;
        }
        if (nearbyPOIs.length === 0) {
          nearbyPOIs = await fetchNearbyPOIs(item.gps.lat, item.gps.lon);
        }
      }
    }
  }

  const hasLocationData = Boolean(primaryGPS || primaryLocation);

  let promptStyleGuidance = '';
  if (style === '探店') {
    let storeLine = '';
    if (keywords) {
      storeLine = `📍 店名/打卡点：${keywords.trim()}`;
    } else if (nearbyPOIs.length > 0) {
      storeLine = `📍 店名/打卡点：【优先从检测到的周边真实商家/地标（如：${nearbyPOIs[0].name}）中选取真实店名】`;
    } else if (hasLocationData) {
      storeLine = `📍 店名/打卡点：【必须填写真实存在的店铺名称！请结合画面视觉（门头招牌文字/菜品特质）与真实GPS坐标，推算或匹配该位置真实存在的一家知名高口碑餐厅、特色咖啡馆或网红打卡店，绝对不允许输出“[在此输入店名]”】`;
    } else {
      storeLine = `📍 店名/打卡点：[在此输入店名或打卡点]`;
    }

    let addressLine = '';
    if (primaryLocation) {
      addressLine = `📍 地址：${primaryLocation}`;
    } else if (primaryGPS) {
      addressLine = `📍 地址：【必须根据GPS坐标推算出真实中文城市、区县和具体街道路名（例如“XX市XX区XX路”），严禁输出经纬度数字，严禁输出“[在此输入地址]”】`;
    } else {
      addressLine = `📍 地址：[在此输入具体地址或商圈]`;
    }

    promptStyleGuidance = `这三款文案均应围绕【探店/打卡】风格进行创作，但侧重点不同：
- 选项一的 styleName 为 “强力种草”：语气兴奋、极具煽动性，突出探店/打卡的特色亮点、招牌特色及消费体验。
- 选项二的 styleName 为 “真实体验”：客观细致，从消费者的第一视角，介绍店内的环境、氛围、服务品质和性价比。
- 选项三的 styleName 为 “避坑与打卡”：精简吸睛，告诉读者哪里拍照最出片，有哪些拍照姿势和探店避坑小建议。

特别要求：为了规范探店/打卡格式，每一款文案的【笔记正文】（body 字段）最开头，必须加入以下规范的结构化基本信息排版（空一行后再接后续详细推荐）：
${storeLine}
${addressLine}
💰 人均：【根据真实店铺消费水平合理预估（如“¥50-80”或“¥120左右”或“[在此输入人均消费]”）】
`;
  } else if (style === '自由定义') {
    const topicDesc = customTopic && customTopic.trim()
      ? `用户设定的内容主题为：“${customTopic.trim()}”`
      : '用户选择了自由主题模式（未填写固定主题词，请紧密结合图片画面内容与 EXIF 拍摄信息自动提炼最贴切的主题）';

    const infoHints = [
      primaryLocation ? `拍摄地：${primaryLocation}` : '',
      primaryDateTime ? `拍摄时间：${primaryDateTime}` : '',
      primaryDevice ? `拍摄设备：${primaryDevice}` : ''
    ].filter(Boolean).join(' · ');

    promptStyleGuidance = `这三款文案均围绕【自由定义主题】进行创作，${topicDesc}。
请深度融合「用户输入主题 + 图片视觉分析内容 + 照片拍摄时空信息${infoHints ? `（${infoHints}）` : ''}」三者共同生成自然、真实、极具网感的小红书笔记（严禁强行套用“📍 店名 / 💰 人均”探店模板，也不要机械生硬地罗列经纬度数字）：
- 选项一的 styleName 为 “氛围种草”：情绪价值与画面感拉满，围绕自定义主题展开故事、细节与心动瞬间。
- 选项二的 styleName 为 “真诚分享”：第一视角口语化分享，自然融入画面细节、拍摄地点/时间/设备氛围。
- 选项三的 styleName 为 “干货金句”：节奏利落、金句或实用亮点突出，结构分明，适合高互动与收藏。`;
  } else if (style === '运动') {
    promptStyleGuidance = `这三款文案均应围绕【运动】风格（如健身、户外、跑步、骑行、球类运动等）进行创作，但侧重点不同：
- 选项一的 styleName 为 “热血打卡”：语气高昂兴奋，极具感染力，突出运动带来的多巴胺快乐、突破自我的痛快体验。
- 选项二的 styleName 为 “经验技巧”：客观专业，介绍运动穿搭、动作要领、装备推荐、拉伸建议等实用干货。
- 选项三的 styleName 为 “运动记录”：真实接地气，记录日常运动的心路历程、碎碎念、挥洒汗水的瞬间，突出坚持的意义。`;
  } else {
    promptStyleGuidance = `这三款文案均应围绕用户设定的自定义风格【${style}】进行创作，但侧重点不同：
- 选项一的 styleName 为 “热情分享”：语气亲切、带有情绪价值，重点介绍相关亮点和核心体验。
- 选项二的 styleName 为 “深度测评”：偏向详细测评、利弊分析或细节描述，有深度和实用性。
- 选项三的 styleName 为 “吸睛亮点”：精练高级，突出重点与反差感，适合快节奏阅读，包含醒目小标题。`;
  }

  let keywordsPrompt = '';
  if (keywords && keywords.trim() !== '') {
    keywordsPrompt = `用户提供的主题/关键词为：“${keywords.trim()}”。请紧密结合这些关键词和主题进行内容创作。`;
  } else {
    keywordsPrompt = `用户未提供具体的关键词，请基于该风格的特点创作一个通用的、具有代表性的小红书爆款模板内容。`;
  }

  // Format EXIF & Location Guidance
  let exifGuidance = '';
  if (parsedExifs.length > 0 && (primaryGPS || primaryLocation || primaryDateTime || primaryDevice)) {
    let exifInfos = [];
    for (let i = 0; i < parsedExifs.length; i++) {
      const info = parsedExifs[i];
      const gpsStr = info.gps ? `纬度 ${info.gps.lat}° (${info.gps.latRef || 'N'}), 经度 ${info.gps.lon}° (${info.gps.lonRef || 'E'})` : '无';
      exifInfos.push(`图片 ${i + 1} EXIF 元数据：
  - 拍摄日期时间: ${info.dateTime || '未知'}
  - 拍摄GPS坐标: ${gpsStr}
  - 拍摄设备: ${info.device || '未知'}`);
    }

    let poiText = '';
    if (nearbyPOIs && nearbyPOIs.length > 0) {
      poiText = `\n- 周边真实存在的商家/POI参考：\n${nearbyPOIs.map((p, idx) => `  ${idx + 1}. 【${p.name}】(${p.type || '地点'}, 距离约${p.distance}) 地址: ${p.address}`).join('\n')}`;
    }

    let gpsDetail = primaryGPS ? `- 真实照片GPS坐标：纬度 ${primaryGPS.lat}° (${primaryGPS.latRef || 'N'}), 经度 ${primaryGPS.lon}° (${primaryGPS.lonRef || 'E'})` : '';
    let locationDetail = primaryLocation ? `- 拍摄地反查中文参考：${primaryLocation}` : (primaryGPS ? '- 拍摄地：请根据上述GPS坐标精准推算真实城市、区县、街道与商圈' : '');
    let timeDetail = primaryDateTime ? `- 真实拍摄时间：${primaryDateTime}` : '';
    let deviceDetail = primaryDevice ? `- 拍摄设备：${primaryDevice}` : '';

    exifGuidance = `
⚠️ 极其重要（照片包含真实EXIF元数据与真实GPS定位，必须精准识别真实城市、街道与店铺）：
检测到这组照片中包含以下真实的 EXIF 拍摄元数据与地理位置：
${[gpsDetail, locationDetail, timeDetail, deviceDetail].filter(Boolean).join('\n')}${poiText}

⚠️ 严格规范与真实性准则：
1. 城市与街道定位：必须根据上述 GPS 坐标与反查信息，准确推算其所处的真实国家、城市、行政区、具体街道路名与所在商圈；
2. 真实餐厅/店铺匹配：
   - 若照片画面（视觉分析中）包含门头招牌文字、菜单、包装或商标，必须优先以画面中识别出的真实店名为主；
   - 若未提供关键词，必须结合画面中呈现的具体餐食饮品特色（如咖啡、拉花、甜点、中餐、日料、火锅等）与该GPS坐标所在街区商圈，推算或匹配该位置真实存在的一家知名高口碑餐厅、特色咖啡店或打卡地标，绝对不允许输出“[在此输入店名]”！
3. 严禁经纬度数字：绝对不要在标题、正文、话题标签或任何结构化信息中输出任何形式的数字经纬度坐标（如“纬度 31.23..., 经度 121.47...”），必须转化为人类可读的真实中文城市与街道地址！
4. 严禁残留占位符：检测到真实GPS坐标时，必须推算并直接填入真实的店名和详细中文地址，绝对不允许输出“[在此输入店名]”或“[在此输入地址]”！

以下是提取出的详细元数据：
${exifInfos.join('\n')}
`;
  } else {
    exifGuidance = `
⚠️ 提示：本组图片未检测到有效的拍摄地 EXIF 信息。
请严格根据用户上传图片的真实视觉画面内容（如画面中可见的物品、建筑、文字、自然风貌）以及用户填写的关键词进行创作，绝对不要假想或套用任何未在画面中体现的特定城市或景区！
`;
  }

  // Analyze image content using Qwen-VL-Plus (multimodal analysis for atmosphere, people, text, objects)
  let visualGuidance = '';
  let combinedDescriptions = visualDescriptions || '';

  if (!combinedDescriptions && images && images.length > 0 && (volcKey || dashscopeApiKey)) {
    const imagesToAnalyze = images.slice(0, 2);
    console.log(`[Copywriter] Analyzing ${imagesToAnalyze.length} (capped at 2) images in parallel...`);
    try {
      const descriptions = await Promise.all(
        imagesToAnalyze.map((img, index) => 
          analyzeImageMultimodal(img, dashscopeApiKey, volcKey)
            .then(desc => desc ? `照片 ${index + 1} 画面细节描述：${desc}` : null)
        )
      );
      
      combinedDescriptions = descriptions.filter(desc => desc !== null).join('\n');
    } catch (err) {
      console.warn('[Copywriter] Multi-image analysis error:', err.message);
    }
  }

  if (combinedDescriptions) {
    visualGuidance = `
重要提示（结合这组照片的整体视觉细节与氛围进行创作）：
我们对您上传的这组照片分别进行了多模态视觉分析，各张照片的细节描述如下：
${combinedDescriptions}

请务必将这几张照片所描绘的画面内容（如具体餐食、商品、运动场景、背景物件等）、画面中的文字招牌/路牌、画面中的人物状态与神态，整合成一个连贯、真实的故事或分享内容。不要只描述其中一张，要巧妙融入所有照片反映的完整场景与体验细节，使图文高度契合、极具种草感染力。
`;
  }

  console.log(`Generating Xiaohongshu copy for style [${style}] and keywords [${keywords}] using Volcano...`);
  const promptContent = `你是一个小红书运营大师与视觉策划博主。请根据用户选择的风格和给出的关键词，为用户生成3款不同情感路线的小红书爆款文案。每一款文案必须包含：
1. 【爆款标题】（包含吸睛的Emoji，字数在20字以内）
2. 【笔记正文】（包含Emoji排版，空行，内容活泼，适合社交分享，字数在150字左右）
3. 【推荐话题标签】（例如 #日常碎片 #我的日常）

这三款文案的风格要求如下：
${promptStyleGuidance}

⚠️ 极其重要约束：除【探店】风格外，其他任何风格（如【旅行心情】、【运动】及自定义风格）的文案正文中，绝对不要出现任何类似于“📍 店名”、“📍 地址”、“💰 人均”等店铺类占位信息或相关的前缀，请直接开始自然的情感/故事正文描写。

${keywordsPrompt}
${exifGuidance}
${visualGuidance}

⚠️ 极其重要格式规范：请直接输出规范的 JSON 格式数据，以便系统直接解析，结构如下：
{
  "options": [
    {
      "styleName": "选项一的 styleName，如：强力种草",
      "title": "直接输出标题，绝对不要包含 '【爆款标题】' 标签前缀",
      "body": "直接输出正文内容，绝对不要包含 '【笔记正文】' 标签前缀",
      "tags": "直接输出话题标签（如 #探店 #美食），绝对不要包含 '【推荐话题标签】' 标签前缀"
    }
  ],
  "coverOptions": [
    {
      "tag": "醒目胶囊角标（例如：⚡ BREAKING 速报 / 🔥 闭眼冲 / 🏷️ 穿搭公式 / ✨ 独家私藏，不超过8字）",
      "title": "极具号召力的主标题大字（短促、反差、吸睛，如：3秒极限绝杀！/ 人均30吃到撑！，8-14字）",
      "subtitle": "副标题补充说明（例如：2026 UTMB OCC 女子前三 / 本地人私藏的老破小，10-18字）"
    },
    {
      "tag": "第二款胶囊角标",
      "title": "第二款号召力大标题",
      "subtitle": "第二款副标题"
    },
    {
      "tag": "第三款胶囊角标",
      "title": "第三款号召力大标题",
      "subtitle": "第三款副标题"
    }
  ]
}
注意：JSON 中的字段值应当是完全纯净的文案本身，千万不要在其内容中夹杂 '【爆款标题】'、'【笔记正文】' 或 '【推荐话题标签】' 这些起提示作用的汉字字符标签！不要输出任何 Markdown 格式包裹（如 \`\`\`json 标记），不要输出任何解释性话语，直接返回纯 JSON 对象。`;

  const text = await callVolcanoChat(volcKey, [
    {
      role: 'user',
      content: promptContent
    }
  ]);

  try {
    const parsed = parseModelJson(text);
    let coverOptions = parsed.coverOptions || [];
    if (!Array.isArray(coverOptions) || coverOptions.length === 0) {
      const firstOpt = parsed.options?.[0] || {};
      coverOptions = [
        {
          tag: style === '运动' ? '⚡ BREAKING 速报' : style === '探店' ? '🔥 必打卡推荐' : '✨ 独家私藏',
          title: firstOpt.title || keywords || '发现生活新美好',
          subtitle: keywords ? `${keywords} · 亲测打卡记录` : '小红书视觉精选指南'
        },
        {
          tag: '🏷️ 深度体验',
          title: firstOpt.title ? `${firstOpt.title.slice(0, 12)}...` : '封神级现场直击',
          subtitle: '全网高赞攻略 · 建议先马后看'
        },
        {
          tag: '⚠️ 闭眼冲指南',
          title: keywords ? `绝不踩雷！${keywords}` : '高赞封神大片机位',
          subtitle: '沉浸式体验 · 真实测评分享'
        }
      ];
    }

    return {
      options: parsed.options || [],
      coverOptions,
      visualDescriptions: combinedDescriptions
    };
  } catch (parseErr) {
    console.warn('JSON parsing failed, returning raw text. Text was:', text);
    return {
      options: [
        {
          styleName: '智能生成文案',
          title: '日常小美好 ✨',
          body: text,
          tags: '#日常碎片 #AI生活记录'
        }
      ],
      coverOptions: [
        {
          tag: '✨ 视觉精选',
          title: '日常碎片记录',
          subtitle: '治愈系生活瞬间'
        }
      ],
      visualDescriptions: combinedDescriptions
    };
  }
}

// AI Copywriting Generator
app.post('/api/ai/generate-copy', async (req, res) => {
  try {
    const result = await executeGenerateCopy(req.body);
    res.json(result);
  } catch (error) {
    console.error('Copy generation error:', error);
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : `文案生成失败: ${error.message}` });
  }
});

// Dedicated AI Cover Title / Headline Executor
async function executeGenerateCoverTitles(body) {
  const { style = '探店', keywords = '', noteTitle = '', noteBody = '', visualDescriptions = '' } = body || {};
  const volcKey = process.env.VOLC_API_KEY;
  if (!volcKey) {
    throw createHttpError(500, 'Volcano Ark Key is not configured on the server.');
  }

  const prompt = `你是一个顶级小红书视觉总监与爆款首图封面策划专家。请根据以下帖子信息，为该帖子的【封面标题图（首图Cover）】提炼 3 组具有极强点击号召力、视觉张力与好奇心驱动的文字组合。

帖子背景信息：
- 风格类型：${style}
- 核心关键词：${keywords || '未提供'}
- 帖子现有标题：${noteTitle || '未命名'}
- 帖子正文摘要：${noteBody ? noteBody.slice(0, 200) : '未提供'}
${visualDescriptions ? `- 画面视觉细节：${visualDescriptions.slice(0, 150)}` : ''}

每一组封面文字必须包含 3 个要素：
1. "tag"：醒目胶囊角标/情绪标签（如：⚡ BREAKING 速报、🔥 必吃榜、🏷️ 穿搭公式、✨ 独家私藏、⚠️ 避坑预警、🎬 电影感、📌 闭眼冲、TOP 1 测评，不超过8个字）
2. "title"：极具号召力的主标题（短促有力、直击好奇心或痛点，适合以特大粗体排在封面中心或穿插在画面主人公身后，如巨幕穿插风、电影大片风、潮流撞色拼贴风、杂志速报风，例如：“氛围感彻底封神”、“3秒极限绝杀！”、“辛芷蕾同款装备”、“反向旅行绝美秘境”、“人均30吃到撑！”、“死磕这家老破小”、“被问了800遍！”，4-12字以内，短促有力）
3. "subtitle"：副标题/背景补充（提供关键细节、时间、地名或补充信息，例如：“2026 UTMB OCC 女子前三”、“本地人才知道的私藏小馆”、“避开99%人群的机位”，10-18字以内）

请直接输出纯 JSON 格式（不要包含任何 markdown 代码块包裹），结构如下：
{
  "coverOptions": [
    {
      "tag": "⚡ BREAKING 速报",
      "title": "3秒极限绝杀！",
      "subtitle": "2026 UTMB OCC 女子前三"
    },
    {
      "tag": "🔥 必打卡指南",
      "title": "...",
      "subtitle": "..."
    },
    {
      "tag": "✨ 独家私藏",
      "title": "...",
      "subtitle": "..."
    }
  ]
}`;

  const text = await callVolcanoChat(volcKey, [
    {
      role: 'user',
      content: prompt
    }
  ]);

  const parsed = parseModelJson(text);
  return {
    coverOptions: parsed.coverOptions || []
  };
}

// Dedicated AI Cover Title / Headline Generator
app.post('/api/ai/generate-cover-titles', async (req, res) => {
  try {
    const result = await executeGenerateCoverTitles(req.body);
    res.json(result);
  } catch (err) {
    console.error('Generate cover titles error:', err);
    res.status(err.statusCode || 500).json({ error: err.statusCode ? err.message : `封面标题生成失败: ${err.message}` });
  }
});
// Helper: Decode base64 image or data URI to Buffer
function decodeBase64ToBuffer(base64Str) {
  const clean = String(base64Str || '').replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '');
  return Buffer.from(clean, 'base64');
}

// Helper: Call Volcano Ark Doubao Seedream image generation/editing with active model fallback
async function callSeedreamImageEdit(volcApiKey, { prompt, images, size, background = null, outputFormat = null }) {
  const envModel = process.env.VOLC_IMAGE_MODEL;
  const defaultModels = [
    'doubao-seedream-5-5-261028',
    'doubao-seedream-5-0-pro-260628',
    'doubao-seedream-5-0-flash-260915',
    'doubao-seedream-4-0-20260415'
  ];
  const candidateModels = envModel
    ? [envModel, ...defaultModels.filter((m) => m !== envModel)]
    : defaultModels;

  let lastError = null;
  for (const model of candidateModels) {
    try {
      const payload = { model, prompt, image: images, size, n: 1, watermark: false };
      if (background) payload.background = background;
      if (outputFormat) payload.output_format = outputFormat;
      const response = await fetch('https://ark.cn-beijing.volces.com/api/v3/images/generations', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${volcApiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(95000)
      });

      if (!response.ok) {
        const errText = await response.text();
        const err = new Error(`Seedream (${model}) HTTP ${response.status}: ${errText}`);
        const isUnavailable =
          response.status === 404 ||
          (response.status === 400 && /ClosedEndpoint|ModelNotOpen|NotFound/i.test(errText));
        if (isUnavailable) {
          console.warn(`[Seedream] Model ${model} unavailable (${response.status}), trying next candidate...`);
          lastError = err;
          continue;
        }
        throw err;
      }

      const data = await response.json();
      const resultUrl = data.data?.[0]?.url;
      if (!resultUrl) {
        throw new Error(`Seedream (${model}) returned OK without image URL`);
      }
      const fallbackMime = outputFormat === 'png' ? 'image/png' : 'image/jpeg';
      const base64 = await convertUrlToBase64(resultUrl, fallbackMime);
      return { base64, model };
    } catch (err) {
      lastError = err;
      if (!/unavailable|ClosedEndpoint|ModelNotOpen|NotFound|HTTP 404/i.test(err.message)) {
        throw err;
      }
    }
  }

  throw lastError || new Error('所有 Seedream 图像模型均不可用');
}

// Helper: Call DashScope wanx2.1-imageedit async task
async function callDashScopeImageEdit(dashscopeApiKey, inputObj, parametersObj = { n: 1 }, maxAttempts = 35) {
  const response = await fetch('https://dashscope.aliyuncs.com/api/v1/services/aigc/image2image/image-synthesis', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${dashscopeApiKey}`,
      'Content-Type': 'application/json',
      'X-DashScope-Async': 'enable'
    },
    body: JSON.stringify({
      model: 'wanx2.1-imageedit',
      input: inputObj,
      parameters: parametersObj
    })
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`DashScope HTTP ${response.status}: ${errText}`);
  }

  const taskData = await response.json();
  const taskId = taskData.output?.task_id || taskData.task_id || taskData.id;
  if (!taskId) {
    throw new Error(`DashScope missing task_id: ${JSON.stringify(taskData)}`);
  }
  const resultUrl = await pollDashScopeTask(taskId, maxAttempts);
  return await convertUrlToBase64(resultUrl);
}

// AI Clutter Recognition for Smart Object Removal
app.post('/api/ai/detect-clutter', async (req, res) => {
  try {
    const { image } = req.body || {};
    if (!image) {
      return res.status(400).json({ error: '请先提供需要扫描的图片数据。' });
    }

    const dashscopeApiKey = process.env.DASHSCOPE_API_KEY;
    const volcApiKey = process.env.VOLC_API_KEY;
    if (!dashscopeApiKey && !volcApiKey) {
      return res.status(500).json({ error: '服务器未配置视觉识别模型 API Key。' });
    }

    const dataUri = ensureDataUri(image);
    const detectPrompt = `你是一位专业摄影后期修图师。请仔细观察这张照片，识别画面中影响构图美感、抢镜或杂乱的多余元素（最多列出 6 个最明显的元素，例如：背景路人、空中电线/电线杆、地面垃圾桶/杂物、桌面纸巾/杂乱小物件、杂乱标识牌/水印、无关反光等）。
注意：不要把照片中的主要拍摄主体（如主人公、主角美食、主建筑）列为杂乱元素！如果画面已经非常干净，可以返回空数组 []。

请直接返回纯 JSON 格式（不要包含 markdown 代码块或额外解释）：
{
  "summary": "简短的画面整洁度评估（25字以内）",
  "items": [
    {
      "id": "c1",
      "label": "具体元素名称（2到8个字）",
      "location": "画面具体方位（如：左侧背景/右下角桌面）",
      "category": "路人"
    }
  ]
}
category 只能从以下选项中选一：路人、杂物、线条、文字、反光。`;

    let rawText = null;

    // 1. Primary: Volcano Ark Multimodal Vision
    if (volcApiKey) {
      const visionModels = [
        'doubao-seed-2-1-pro-260915',
        'doubao-seed-2-1-turbo-260628',
        'doubao-seed-2-1-lite-260915'
      ];
      for (const model of visionModels) {
        try {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 25000);
          const vRes = await fetch('https://ark.cn-beijing.volces.com/api/v3/chat/completions', {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${volcApiKey}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              model,
              messages: [
                {
                  role: 'user',
                  content: [
                    { type: 'text', text: detectPrompt },
                    { type: 'image_url', image_url: { url: dataUri } }
                  ]
                }
              ]
            }),
            signal: controller.signal
          });
          clearTimeout(timeoutId);
          if (vRes.ok) {
            const vData = await vRes.json();
            rawText = vData.choices?.[0]?.message?.content?.trim() || null;
            if (rawText) {
              console.log(`[DetectClutter] Volcano ${model} succeeded.`);
              break;
            }
          } else {
            console.warn(`[DetectClutter] Volcano ${model} HTTP ${vRes.status}:`, await vRes.text());
          }
        } catch (err) {
          console.warn(`[DetectClutter] Volcano ${model} error:`, err.message);
        }
      }
    }

    // 2. Fallback: DashScope Qwen-VL (downscaled + Flash-first + bounded max_tokens)
    if (!rawText && dashscopeApiKey) {
      const compactUri = await prepareVisionDataUri(image, 768);
      const primaryVlModel = (process.env.DASHSCOPE_VL_MODEL || 'qwen-vl-flash').trim();
      const vlFallbackModels = primaryVlModel === 'qwen-vl-plus' ? ['qwen-vl-plus'] : [primaryVlModel, 'qwen-vl-plus'];
      for (const vlModel of vlFallbackModels) {
        if (rawText) break;
        try {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 15000);
          const vlRes = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${dashscopeApiKey}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              model: vlModel,
              max_tokens: 320,
              enable_thinking: false,
              messages: [
                {
                  role: 'user',
                  content: [
                    { type: 'text', text: detectPrompt },
                    { type: 'image_url', image_url: { url: compactUri } }
                  ]
                }
              ]
            }),
            signal: controller.signal
          });
          clearTimeout(timeoutId);
          if (vlRes.ok) {
            const vlData = await vlRes.json();
            rawText = vlData.choices?.[0]?.message?.content?.trim() || null;
          } else {
            console.warn(`[DetectClutter] ${vlModel} failed:`, vlRes.status, await vlRes.text());
          }
        } catch (err) {
          console.warn(`[DetectClutter] ${vlModel} error:`, err.message);
        }
      }
    }

    if (!rawText) {
      throw new Error('视觉识别服务暂时不可用，请稍后重试或使用手动涂抹消除。');
    }

    let parsed = { summary: '已完成画面扫描', items: [] };
    try {
      parsed = parseModelJson(rawText);
    } catch (parseErr) {
      console.warn('[DetectClutter] JSON parse fallback:', parseErr.message, rawText);
    }

    const items = Array.isArray(parsed?.items)
      ? parsed.items
          .filter((item) => item && item.label)
          .slice(0, 6)
          .map((item, idx) => ({
            id: String(item.id || `c${idx + 1}`),
            label: String(item.label).trim(),
            location: String(item.location || '画面内').trim(),
            category: String(item.category || '杂物').trim()
          }))
      : [];

    const summary = parsed?.summary
      ? String(parsed.summary).trim()
      : (items.length > 0 ? `共识别到 ${items.length} 处可清理的干扰元素` : '画面构图非常干净，未发现明显杂乱元素');

    res.json({ summary, items });
  } catch (err) {
    console.error('[DetectClutter] Error:', err);
    res.status(500).json({ error: `AI 识别杂物失败: ${err.message}` });
  }
});

// AI Image Editing (Generative Outpainting, Clutter Removal, Brush Inpainting, Foreground/Background Bokeh)
app.post('/api/ai/edit-image', async (req, res) => {
  try {
    const {
      image,
      mode,
      width,
      height,
      targetAspect = '3:4',
      anchor = 'center',
      zoomOut = 1.0,
      prompt = '',
      preset = '',
      items = [],
      mask = '',
      intensity = 'medium',
      focusTarget = ''
    } = req.body || {};

    if (!image) {
      return res.status(400).json({ error: '缺少待编辑的图片数据。' });
    }
    const validModes = [
      'outpaint',
      'remove_clutter',
      'remove_mask',
      'blur_background',
      'blur_foreground',
      'custom_edit'
    ];
    if (!validModes.includes(mode)) {
      return res.status(400).json({ error: `不支持的修图模式: ${mode}` });
    }

    const volcApiKey = process.env.VOLC_API_KEY;
    const dashscopeApiKey = process.env.DASHSCOPE_API_KEY;
    if (!volcApiKey && !dashscopeApiKey) {
      return res.status(500).json({ error: '服务器未配置 VOLC_API_KEY 或 DASHSCOPE_API_KEY。' });
    }

    const imageDataUri = ensureDataUri(image);
    const origRawBuf = decodeBase64ToBuffer(image);
    const origMeta = await sharp(origRawBuf).metadata();
    const origW = parseInt(width, 10) || origMeta.width || 1024;
    const origH = parseInt(height, 10) || origMeta.height || 1024;

    let resultBase64 = null;
    let usedModel = '';
    let volcError = null;

    if (mode === 'outpaint') {
      const parts = String(targetAspect).split(':').map(Number);
      const rw = parts[0] > 0 ? parts[0] : 3;
      const rh = parts[1] > 0 ? parts[1] : 4;
      const targetRatio = rw / rh;
      const origRatio = origW / origH;
      const requestedZoom = Math.min(1.5, Math.max(1.0, parseFloat(zoomOut) || 1.0));
      const effectiveZoom =
        Math.abs(targetRatio - origRatio) / origRatio < 0.02 && requestedZoom <= 1.02
          ? 1.15
          : requestedZoom;
      const targetSize = calculateSeedreamSize(targetRatio * 1000, 1000);
      const userHint = prompt && prompt.trim() ? `，延伸场景参考：${prompt.trim()}` : '';

      // Compute normalized inner photo placement matching frontend blueprint
      let baseInnerW;
      let baseInnerH;
      if (targetRatio > origRatio) {
        baseInnerH = 1.0;
        baseInnerW = origRatio / targetRatio;
      } else {
        baseInnerW = 1.0;
        baseInnerH = targetRatio / origRatio;
      }
      const innerW = Math.min(1.0, baseInnerW / effectiveZoom);
      const innerH = Math.min(1.0, baseInnerH / effectiveZoom);
      const slackX = Math.max(0, 1.0 - innerW);
      const slackY = Math.max(0, 1.0 - innerH);
      let innerX = slackX / 2;
      let innerY = slackY / 2;
      if (anchor === 'top') innerY = 0;
      else if (anchor === 'bottom') innerY = slackY;
      else if (anchor === 'left') innerX = 0;
      else if (anchor === 'right') innerX = slackX;

      if (volcApiKey) {
        try {
          const canvasLong = 1440;
          const canvasW = targetRatio >= 1 ? canvasLong : Math.max(256, Math.round(canvasLong * targetRatio));
          const canvasH = targetRatio >= 1 ? Math.max(256, Math.round(canvasLong / targetRatio)) : canvasLong;
          const dw = Math.max(16, Math.round(canvasW * innerW));
          const dh = Math.max(16, Math.round(canvasH * innerH));
          const dx = Math.max(0, Math.min(canvasW - dw, Math.round(canvasW * innerX)));
          const dy = Math.max(0, Math.min(canvasH - dh, Math.round(canvasH * innerY)));

          const hasTop = dy > 4;
          const hasBottom = canvasH - (dy + dh) > 4;
          const hasLeft = dx > 4;
          const hasRight = canvasW - (dx + dw) > 4;

          let blankSidesDesc = '四周';
          if (hasTop && hasBottom && !hasLeft && !hasRight) blankSidesDesc = '上下两侧';
          else if (!hasTop && !hasBottom && hasLeft && hasRight) blankSidesDesc = '左右两侧';
          else if (hasTop && !hasBottom && !hasLeft && !hasRight) blankSidesDesc = '上方';
          else if (!hasTop && hasBottom && !hasLeft && !hasRight) blankSidesDesc = '下方';
          else if (!hasTop && !hasBottom && hasLeft && !hasRight) blankSidesDesc = '左侧';
          else if (!hasTop && !hasBottom && !hasLeft && hasRight) blankSidesDesc = '右侧';

          const resizedInnerBuf = await sharp(origRawBuf)
            .resize(dw, dh, { fit: 'fill' })
            .toBuffer();
          const paddedCanvasBuf = await sharp({
            create: {
              width: canvasW,
              height: canvasH,
              channels: 3,
              background: { r: 255, g: 255, b: 255 }
            }
          })
            .composite([{ input: resizedInnerBuf, left: dx, top: dy }])
            .jpeg({ quality: 92 })
            .toBuffer();
          const paddedCanvasUri = `data:image/jpeg;base64,${paddedCanvasBuf.toString('base64')}`;

          const seedreamPrompt = `这是一张${blankSidesDesc}留有纯白色空白区域的待扩图画布。请将${blankSidesDesc}所有纯白色空白区域完整自然地补全为实拍画面，沿着原实拍照片边缘的建筑、景物、天空、地面、人物衣着与光线无缝向外延展，生成一张浑然一体的 ${rw}:${rh} 单张真实摄影照片${userHint}。严格要求：严禁残留任何白色留白、相框、画中画或直线拼接分界线；画布中原本已有的实拍区域的构图、人物面容、物体、比例和透视必须完全保持原样。`;

          console.log(`[EditImage:outpaint] Seedream white-canvas target=${targetAspect} canvas=${canvasW}x${canvasH} inner=${dw}x${dh}+${dx}+${dy} size=${targetSize}`);
          const resObj = await callSeedreamImageEdit(volcApiKey, {
            prompt: seedreamPrompt,
            images: [paddedCanvasUri],
            size: targetSize
          });
          resultBase64 = resObj.base64;
          usedModel = resObj.model;
        } catch (err) {
          volcError = err;
          console.warn('[EditImage:outpaint] Seedream failed:', err.message);
          if (!dashscopeApiKey) throw err;
        }
      }

      if (!resultBase64 && dashscopeApiKey) {
        const zoom = effectiveZoom;
        let topScale = zoom;
        let bottomScale = zoom;
        let leftScale = zoom;
        let rightScale = zoom;
        if (targetRatio > origRatio) {
          const factor = targetRatio / origRatio;
          const totalX = factor * zoom;
          if (anchor === 'left') {
            leftScale = Math.min(2.0, zoom);
            rightScale = Math.min(2.0, Math.max(1.0, totalX * 1.25));
          } else if (anchor === 'right') {
            rightScale = Math.min(2.0, zoom);
            leftScale = Math.min(2.0, Math.max(1.0, totalX * 1.25));
          } else {
            leftScale = Math.min(2.0, totalX);
            rightScale = Math.min(2.0, totalX);
          }
        } else if (targetRatio < origRatio) {
          const factor = origRatio / targetRatio;
          const totalY = factor * zoom;
          if (anchor === 'top') {
            topScale = Math.min(2.0, zoom);
            bottomScale = Math.min(2.0, Math.max(1.0, totalY * 1.25));
          } else if (anchor === 'bottom') {
            bottomScale = Math.min(2.0, zoom);
            topScale = Math.min(2.0, Math.max(1.0, totalY * 1.25));
          } else {
            topScale = Math.min(2.0, totalY);
            bottomScale = Math.min(2.0, totalY);
          }
        }

        const expandPrompt = `自然向四周延展画面背景与环境细节，与原图光线、透视、质感无缝融合${userHint}`;
        console.log(`[EditImage:outpaint] DashScope expand scales T=${topScale.toFixed(2)} B=${bottomScale.toFixed(2)} L=${leftScale.toFixed(2)} R=${rightScale.toFixed(2)}`);
        try {
          resultBase64 = await callDashScopeImageEdit(
            dashscopeApiKey,
            { function: 'expand', base_image_url: imageDataUri, prompt: expandPrompt },
            {
              n: 1,
              top_scale: Number(topScale.toFixed(2)),
              bottom_scale: Number(bottomScale.toFixed(2)),
              left_scale: Number(leftScale.toFixed(2)),
              right_scale: Number(rightScale.toFixed(2))
            },
            35
          );
          usedModel = 'dashscope-wanx-expand';
        } catch (dsErr) {
          if (volcError && /HTTP 401|InvalidApiKey/i.test(dsErr.message)) {
            throw volcError;
          }
          throw dsErr;
        }

        // Ensure exact target ratio if DashScope 2.0x cap caused slight ratio drift
        const dsBuf = decodeBase64ToBuffer(resultBase64);
        const dsMeta = await sharp(dsBuf).metadata();
        if (dsMeta.width && dsMeta.height) {
          const dsRatio = dsMeta.width / dsMeta.height;
          if (Math.abs(dsRatio - targetRatio) / targetRatio > 0.03) {
            const cropW = dsRatio > targetRatio ? Math.round(dsMeta.height * targetRatio) : dsMeta.width;
            const cropH = dsRatio > targetRatio ? dsMeta.height : Math.round(dsMeta.width / targetRatio);
            const croppedBuf = await sharp(dsBuf)
              .resize(cropW, cropH, { fit: 'cover', position: 'centre' })
              .jpeg({ quality: 95 })
              .toBuffer();
            resultBase64 = `data:image/jpeg;base64,${croppedBuf.toString('base64')}`;
          }
        }
      }
    } else if (mode === 'remove_clutter') {
      const itemDescriptions = Array.isArray(items)
        ? items
            .map((it) => (typeof it === 'string' ? it : `${it.label}${it.location ? `（位于${it.location}）` : ''}`))
            .filter(Boolean)
        : [];
      const customDesc = prompt && prompt.trim() ? prompt.trim() : '';
      const targetsText = [...itemDescriptions, customDesc].filter(Boolean).join('、');
      if (!targetsText) {
        return res.status(400).json({ error: '请至少选择一个需要消除的杂乱元素，或输入消除描述。' });
      }

      const size = calculateSeedreamSize(origW, origH);
      const cleanPrompt = `专业摄影无痕修图消除（Object Removal）：请精准且完全无痕地移除画面中的以下干扰杂物元素：【${targetsText}】。并用周围自然合理的背景纹理、地面墙面结构、光线与景深效果无缝填补被移除区域。严格要求：除了上述指定的杂乱元素之外，画面中的人物主体、面容神态、服装、核心物体、构图比例和整体色调必须 100% 保持原样不变。Cleanly remove only the specified distracting objects and inpaint the background naturally while keeping the main subject and composition completely untouched.`;

      if (volcApiKey) {
        try {
          console.log(`[EditImage:remove_clutter] Seedream targets=${targetsText}`);
          const resObj = await callSeedreamImageEdit(volcApiKey, {
            prompt: cleanPrompt,
            images: [imageDataUri],
            size
          });
          resultBase64 = resObj.base64;
          usedModel = resObj.model;
        } catch (err) {
          volcError = err;
          console.warn('[EditImage:remove_clutter] Seedream failed:', err.message);
          if (!dashscopeApiKey) throw err;
        }
      }

      if (!resultBase64 && dashscopeApiKey) {
        try {
          resultBase64 = await callDashScopeImageEdit(
            dashscopeApiKey,
            { function: 'description_edit', base_image_url: imageDataUri, prompt: cleanPrompt },
            { n: 1 },
            35
          );
          usedModel = 'dashscope-wanx-edit';
        } catch (dsErr) {
          if (volcError && /HTTP 401|InvalidApiKey/i.test(dsErr.message)) {
            throw volcError;
          }
          throw dsErr;
        }
      }
    } else if (mode === 'remove_mask') {
      if (!mask) {
        return res.status(400).json({ error: '请先在画面上涂抹需要消除的区域。' });
      }

      const maskRawBuf = decodeBase64ToBuffer(mask);
      const maxEdge = 1536;
      const minEdge = 512;
      let normW = origMeta.width || origW;
      let normH = origMeta.height || origH;
      const longSide = Math.max(normW, normH);
      const shortSide = Math.min(normW, normH);
      if (longSide > maxEdge) {
        const s = maxEdge / longSide;
        normW = Math.round(normW * s);
        normH = Math.round(normH * s);
      } else if (shortSide < minEdge) {
        const s = Math.min(maxEdge / longSide, minEdge / shortSide);
        normW = Math.round(normW * s);
        normH = Math.round(normH * s);
      }

      const normOrigBuf = await sharp(origRawBuf)
        .resize(normW, normH, { fit: 'fill' })
        .jpeg({ quality: 94 })
        .toBuffer();
      const normMaskBuf = await sharp(maskRawBuf)
        .resize(normW, normH, { fit: 'fill' })
        .grayscale()
        .threshold(100)
        .png()
        .toBuffer();

      const normOrigUri = `data:image/jpeg;base64,${normOrigBuf.toString('base64')}`;
      const normMaskUri = `data:image/png;base64,${normMaskBuf.toString('base64')}`;
      const hintSuffix = prompt && prompt.trim() ? `，背景补全参考：${prompt.trim()}` : '';

      // Primary: Volcano Seedream with red visual mask overlay guide
      if (volcApiKey) {
        try {
          const redAlphaRaw = await sharp(normMaskBuf)
            .grayscale()
            .linear(0.7, 0)
            .raw()
            .toBuffer();
          const redOverlayBuf = await sharp({
            create: {
              width: normW,
              height: normH,
              channels: 3,
              background: { r: 255, g: 16, b: 84 }
            }
          })
            .joinChannel(redAlphaRaw, { raw: { width: normW, height: normH, channels: 1 } })
            .png()
            .toBuffer();

          const guideBuf = await sharp(normOrigBuf)
            .composite([{ input: redOverlayBuf, blend: 'over' }])
            .jpeg({ quality: 92 })
            .toBuffer();
          const guideUri = `data:image/jpeg;base64,${guideBuf.toString('base64')}`;
          const seedreamSize = calculateSeedreamSize(normW, normH);
          const maskPrompt = `精准消除局部涂抹区域：第2张参考图中用半透明洋红色涂抹覆盖的区域是需要被移除的杂物${hintSuffix}。请对照第1张原图，仅将涂抹区域内的物体完全无痕移除，并根据周围环境自动补全自然背景，未涂抹的其他区域必须与第1张原图完全一致。`;

          try {
            const resObj = await callSeedreamImageEdit(volcApiKey, {
              prompt: maskPrompt,
              images: [normOrigUri, guideUri],
              size: seedreamSize
            });
            resultBase64 = resObj.base64;
            usedModel = resObj.model;
          } catch (multiErr) {
            console.warn('[EditImage:remove_mask] Seedream 2-image guide failed, retrying single guide image:', multiErr.message);
            const resObj = await callSeedreamImageEdit(volcApiKey, {
              prompt: `请把图中半透明洋红色涂抹覆盖的杂物区域完全无痕消除，去掉洋红色标记并用周围自然的背景纹理无缝补全${hintSuffix}，其余未标记区域保持原样不变。`,
              images: [guideUri],
              size: seedreamSize
            });
            resultBase64 = resObj.base64;
            usedModel = resObj.model;
          }
        } catch (err) {
          volcError = err;
          console.warn('[EditImage:remove_mask] Seedream failed:', err.message);
          if (!dashscopeApiKey) throw err;
        }
      }

      // Fallback: DashScope wanx2.1-imageedit description_edit_with_mask
      if (!resultBase64 && dashscopeApiKey) {
        try {
          console.log(`[EditImage:remove_mask] DashScope masked inpaint ${normW}x${normH}`);
          resultBase64 = await callDashScopeImageEdit(
            dashscopeApiKey,
            {
              function: 'description_edit_with_mask',
              base_image_url: normOrigUri,
              mask_image_url: normMaskUri,
              prompt: `无痕移除白色遮罩区域内的多余杂物与元素，根据周围环境纹理、透视与光影自然无缝补全背景${hintSuffix}`
            },
            { n: 1 },
            35
          );
          usedModel = 'dashscope-wanx-inpaint';
        } catch (dsErr) {
          if (volcError && /HTTP 401|InvalidApiKey/i.test(dsErr.message)) {
            throw volcError;
          }
          throw dsErr;
        }
      }

      // Feathered Mask Post-Composite: guarantees 100% pixel-exact preservation outside user mask
      if (resultBase64 && origMeta.width && origMeta.height) {
        try {
          const ow = origMeta.width;
          const oh = origMeta.height;
          const aiOutBuf = decodeBase64ToBuffer(resultBase64);
          const outResizedBuf = await sharp(aiOutBuf).resize(ow, oh, { fit: 'fill' }).removeAlpha().toBuffer();
          const featherRadius = Math.max(2, Math.round(Math.min(ow, oh) * 0.008));
          const featheredMaskRaw = await sharp(maskRawBuf)
            .resize(ow, oh, { fit: 'fill' })
            .grayscale()
            .blur(featherRadius)
            .raw()
            .toBuffer();
          const maskedPatchBuf = await sharp(outResizedBuf)
            .joinChannel(featheredMaskRaw, { raw: { width: ow, height: oh, channels: 1 } })
            .png()
            .toBuffer();
          const compositedBuf = await sharp(origRawBuf)
            .composite([{ input: maskedPatchBuf, blend: 'over' }])
            .jpeg({ quality: 95 })
            .toBuffer();
          resultBase64 = `data:image/jpeg;base64,${compositedBuf.toString('base64')}`;
        } catch (compErr) {
          console.warn('[EditImage:remove_mask] Feathered composite skipped:', compErr.message);
        }
      }
    } else if (mode === 'blur_background' || mode === 'blur_foreground') {
      const intensityMap = {
        light: '轻微自然的光学景深虚化（等效 f/2.8 镜头柔和焦外）',
        medium: '浓郁高级的奶油大光圈人像虚化（等效 f/1.8 镜头焦外光斑）',
        strong: '极具电影感的极致浅景深虚化（等效 f/1.2 梦幻散景光斑）'
      };
      const bokehDesc = intensityMap[intensity] || intensityMap.medium;
      const focusHint = focusTarget && focusTarget.trim() ? focusTarget.trim() : '';
      const size = calculateSeedreamSize(origW, origH);

      let bokehPrompt = '';
      if (mode === 'blur_background') {
        const subjectPhrase = focusHint ? `画面中的【${focusHint}】及核心前景主体` : '画面前景核心人物或主要拍摄主体';
        bokehPrompt = `单反大光圈光学背景虚化效果：保持${subjectPhrase}的清晰度、五官神态、边缘细节与色彩质感 100% 锐利且完全不变；仅对人物/主体身后的背景环境施加真实自然的光学景深虚化，呈现${bokehDesc}，保留真实距离过渡梯度与自然柔和的焦外圆润光斑，禁止改变构图或重绘主体。Realistic optical background bokeh blur (${intensity}), keep main foreground subject razor-sharp and completely unchanged.`;
      } else {
        const bgPhrase = focusHint ? `画面中后景的【${focusHint}】` : '画面中远景与背景主体风景';
        bokehPrompt = `摄影前景虚化景深效果：像相机对焦在远景一样，保持${bgPhrase}完全清晰锐利且细节不变；对靠近镜头最近的前景边缘物体、前景遮挡物或底部近景施加自然柔和的浅景深虚化，呈现${bokehDesc}，营造透过朦胧前景窥探清晰主体的电影级空间纵深感，禁止改变构图与色彩基调。Realistic optical foreground blur (${intensity}), keep midground/background subject sharp and clear.`;
      }

      if (volcApiKey) {
        try {
          console.log(`[EditImage:${mode}] Seedream intensity=${intensity}`);
          const resObj = await callSeedreamImageEdit(volcApiKey, {
            prompt: bokehPrompt,
            images: [imageDataUri],
            size
          });
          resultBase64 = resObj.base64;
          usedModel = resObj.model;
        } catch (err) {
          volcError = err;
          console.warn(`[EditImage:${mode}] Seedream failed:`, err.message);
          if (!dashscopeApiKey) throw err;
        }
      }

      if (!resultBase64 && dashscopeApiKey) {
        try {
          resultBase64 = await callDashScopeImageEdit(
            dashscopeApiKey,
            { function: 'description_edit', base_image_url: imageDataUri, prompt: bokehPrompt },
            { n: 1 },
            35
          );
          usedModel = 'dashscope-wanx-edit';
        } catch (dsErr) {
          if (volcError && /HTTP 401|InvalidApiKey/i.test(dsErr.message)) {
            throw volcError;
          }
          throw dsErr;
        }
      }
    } else if (mode === 'custom_edit') {
      const size = calculateSeedreamSize(origW, origH);
      if (!prompt || !prompt.trim()) {
        return res.status(400).json({ error: '请输入你想修改的内容描述。' });
      }
      const editPrompt = `像素级精准单轮图像编辑：严格且仅按照以下要求对原图进行修改——【${prompt.trim()}】。极其重要：除了上述明确要求修改的局部区域或光影属性之外，画面中未涉及的其他主体、人物五官神态、背景结构、构图比例与原有色彩必须保持 100% 像素级稳定不变，自然真实，禁止整图重绘或改变人物长相。`;

      if (volcApiKey) {
        try {
          console.log(`[EditImage:custom_edit] Seedream prompt length=${prompt.trim().length}`);
          const resObj = await callSeedreamImageEdit(volcApiKey, {
            prompt: editPrompt,
            images: [imageDataUri],
            size
          });
          resultBase64 = resObj.base64;
          usedModel = resObj.model;
        } catch (err) {
          volcError = err;
          console.warn('[EditImage:custom_edit] Seedream failed:', err.message);
          if (!dashscopeApiKey) throw err;
        }
      }

      if (!resultBase64 && dashscopeApiKey) {
        try {
          resultBase64 = await callDashScopeImageEdit(
            dashscopeApiKey,
            { function: 'description_edit', base_image_url: imageDataUri, prompt: editPrompt },
            { n: 1 },
            35
          );
          usedModel = 'dashscope-wanx-edit';
        } catch (dsErr) {
          if (volcError && /HTTP 401|InvalidApiKey/i.test(dsErr.message)) {
            throw volcError;
          }
          throw dsErr;
        }
      }
    }

    if (!resultBase64) {
      throw new Error('图像编辑服务未能返回有效结果。');
    }

    const finalBase64 = await copyAndModifyExif(image, resultBase64, mode, usedModel || 'ai-editor');
    const outBuf = decodeBase64ToBuffer(finalBase64);
    const outMeta = await sharp(outBuf).metadata();

    res.json({
      image: finalBase64,
      width: outMeta.width || origW,
      height: outMeta.height || origH,
      model: usedModel,
      mode
    });
  } catch (err) {
    console.error('[EditImage] ❌ Error:', err);
    res.status(500).json({ error: `AI 修图失败: ${err.message}` });
  }
});

// Seedream 5.5 Native RGBA Transparent Cutout & Sticker Executor
async function executeCutout(body) {
  const {
    image,
    width,
    height,
    mode = 'subject_mask',
    subjectHint = '',
    stickerStyle = 'white-border'
  } = body || {};

  if (!image) {
    throw createHttpError(400, '缺少待抠图的图片数据。');
  }
  const volcApiKey = process.env.VOLC_API_KEY;
  if (!volcApiKey) {
    throw createHttpError(500, '服务器未配置 VOLC_API_KEY，无法调用透明抠图。');
  }

  const imageDataUri = ensureDataUri(image);
  const origRawBuf = decodeBase64ToBuffer(image);
  const origMeta = await sharp(origRawBuf).metadata();
  const origW = parseInt(width, 10) || origMeta.width || 1024;
  const origH = parseInt(height, 10) || origMeta.height || 1024;

  const hint = subjectHint && subjectHint.trim() ? `【${subjectHint.trim()}】` : '画面中最核心的前景主体（人物、宠物、美食饮品、商品或主建筑）';
  let size = calculateSeedreamSize(origW, origH);
  let cutoutPrompt = '';

  if (mode === 'sticker') {
    size = '2048x2048';
    const styleMap = {
      'white-border': '将提取出的主体制作成潮酷手账模切贴纸效果：主体外围包裹一圈均匀干净的纯白色手账贴纸白边与极其柔和的微立体阴影，主体保持真实照片质感',
      '3d-chibi': '将提取出的主体重绘为软萌可爱的 3D Q 版潮玩盲盒质感模切贴纸，圆润反光粘土漆面，外围包裹干净均匀的纯白贴纸描边',
      'hand-drawn': '将提取出的主体转化为精致温暖的日系插画风手账贴纸，细腻水彩笔触搭配一圈干净的纯白手账贴纸白边'
    };
    const stickerDesc = styleMap[stickerStyle] || styleMap['white-border'];
    cutoutPrompt = `提取图中的${hint}，${stickerDesc}，贴纸居中完整展示，贴纸以外的其余区域必须为 100% 完全透明背景（Alpha=0），边缘干净利落无杂点。`;
  } else {
    cutoutPrompt = `高精度语义抠图提取：精准抠出图中的${hint}，彻底移除其余所有背景环境使其变为 100% 完全透明背景（Alpha=0）。极其重要：被抠出主体在画布中的像素位置、大小比例、轮廓朝向、五官与细节必须与原图保持 100% 严格对齐不移动不变形，保留发丝与透明物体的细腻边缘过渡。`;
  }

  console.log(`[Cutout] mode=${mode}, size=${size}, hint=${subjectHint || 'auto'}`);
  const resObj = await callSeedreamImageEdit(volcApiKey, {
    prompt: cutoutPrompt,
    images: [imageDataUri],
    size,
    background: 'transparent',
    outputFormat: 'png'
  });

  const outBuf = decodeBase64ToBuffer(resObj.base64);
  const outMeta = await sharp(outBuf).metadata();

  return {
    image: resObj.base64,
    width: outMeta.width || origW,
    height: outMeta.height || origH,
    hasAlpha: Boolean(outMeta.hasAlpha),
    model: resObj.model,
    mode
  };
}

// Seedream 5.5 Native RGBA Transparent Cutout & Sticker Generator
app.post('/api/ai/cutout', async (req, res) => {
  try {
    const result = await executeCutout(req.body);
    res.json(result);
  } catch (err) {
    console.error('[Cutout] ❌ Error:', err);
    res.status(err.statusCode || 500).json({ error: err.statusCode ? err.message : `透明抠图失败: ${err.message}` });
  }
});

// Seedream 5.5 Native Typography Magazine Poster / Guide Card Executor
async function executeGeneratePoster(body) {
  const {
    image,
    width,
    height,
    posterStyle = 'vogue-mag',
    tag = '',
    title = '',
    subtitle = '',
    extraNotes = '',
    exifText = '',
    targetAspect = 'original'
  } = body || {};

  if (!image) {
    throw createHttpError(400, '缺少待制作封面的图片数据。');
  }
  if (!title || !title.trim()) {
    throw createHttpError(400, '请填写封面主标题。');
  }

  const volcApiKey = process.env.VOLC_API_KEY;
  if (!volcApiKey) {
    throw createHttpError(500, '服务器未配置 VOLC_API_KEY。');
  }

  const imageDataUri = ensureDataUri(image);
  const origRawBuf = decodeBase64ToBuffer(image);
  const origMeta = await sharp(origRawBuf).metadata();
  const origW = parseInt(width, 10) || origMeta.width || 1024;
  const origH = parseInt(height, 10) || origMeta.height || 1024;

  let size = calculateSeedreamSize(origW, origH);
  if (targetAspect && targetAspect !== 'original') {
    const parts = String(targetAspect).split(':').map(Number);
    if (parts[0] > 0 && parts[1] > 0) {
      size = calculateSeedreamSize((parts[0] / parts[1]) * 1000, 1000);
    }
  }

  const styleGuides = {
    'vogue-mag': '高端时尚大刊（VOGUE / Kinfolk 杂志封面风格）：利用画面留白布置大号极简黑体或衬线中文主标题，主标题可自然穿插于人物或主体建筑后方营造 3D 景深，搭配顶部细线刊头标签与角落精致小字导读，高级呼吸感留白，不遮挡人物面部',
    'store-card': '小红书爆款探店/打卡攻略信息卡风格：保持实拍画面清晰诱人，在画面合适留白处设计高颜值半透明磨砂胶囊标签、精简指引小箭头与清晰工整的中文卡片小字排版，层次分明极易种草点击',
    'cinema-3d': '电影级立体光影文字大片风格：采用充满张力的电影感立体金属或霓虹质感大字排版，文字与画面中的阳光阴影、景深虚化自然融合，极具视觉冲击力与故事感',
    'scrapbook-guide': '日系手账拼贴攻略页风格：融入撕边纸胶带、手写体笔记标注、高亮荧光笔下划线与可爱小标签贴纸，在真实照片上做出极具生活感与人情味的小红书高赞攻略封面'
  };

  const styleDesc = styleGuides[posterStyle] || styleGuides['vogue-mag'];
  const textLines = [
    tag && tag.trim() ? `- 顶部角标/栏目签（准确渲染汉字，勿改字）："${tag.trim()}"` : '',
    `- 核心主标题大字（最醒目视觉焦点，准确渲染汉字，勿错别字）："${title.trim()}"`,
    subtitle && subtitle.trim() ? `- 副标题说明（清晰可读中等字号）："${subtitle.trim()}"` : '',
    extraNotes && extraNotes.trim() ? `- 攻略小字标注/细节标签（清晰工整小字）："${extraNotes.trim()}"` : '',
    exifText && exifText.trim() ? `- 角落极简胶片风拍摄印记小字："${exifText.trim()}"` : ''
  ].filter(Boolean).join('\n');

  const posterPrompt = `小红书高颜值原生文字大片封面设计：以参考实拍照片为底图（保持照片主体人物、面容、美食、建筑与整体美感高度忠实不扭曲，如目标画幅与原图不同则自然无缝延展边缘），进行【${styleDesc}】视觉排版设计。
请在画面中准确、工整、无错别字地直接渲染以下中文文案文字：
${textLines}
排版要求：文字层级清晰、中文字形端正美观无乱码变形、与画面光影色温和谐统一、重要文字避开人脸与核心主体重点部位。`;

  console.log(`[GeneratePoster] style=${posterStyle}, size=${size}, title=${title.trim()}`);
  const resObj = await callSeedreamImageEdit(volcApiKey, {
    prompt: posterPrompt,
    images: [imageDataUri],
    size
  });

  const finalBase64 = await copyAndModifyExif(image, resObj.base64, 'ai_poster', resObj.model);
  const outBuf = decodeBase64ToBuffer(finalBase64);
  const outMeta = await sharp(outBuf).metadata();

  return {
    image: finalBase64,
    width: outMeta.width || origW,
    height: outMeta.height || origH,
    model: resObj.model,
    posterStyle
  };
}

// Seedream 5.5 Native Typography Magazine Poster / Guide Card Generator
app.post('/api/ai/generate-poster', async (req, res) => {
  try {
    const result = await executeGeneratePoster(req.body);
    res.json(result);
  } catch (err) {
    console.error('[GeneratePoster] ❌ Error:', err);
    res.status(err.statusCode || 500).json({ error: err.statusCode ? err.message : `AI 大刊封面直出失败: ${err.message}` });
  }
});

// Cloud SpektraLab Film Developing Executor
async function executeSpektraDevelop(body) {
  const { image, film = 'kodak_portra_400', paper = null, maxEdge = 2048 } = body || {};
  if (!image) {
    throw createHttpError(400, '缺少待冲印的底片图像数据。');
  }
  const developed = await developSpektraCloud({ image, film, paper, maxEdge });
  const finalBase64 = await copyAndModifyExif(image, developed.image, `spektra_${developed.film}`, 'SpektraLab Cloud');
  return {
    ...developed,
    image: finalBase64
  };
}

app.post('/api/spektra/develop', async (req, res) => {
  try {
    const result = await executeSpektraDevelop(req.body);
    res.json(result);
  } catch (err) {
    console.error('[SpektraCloud] ❌ Error:', err);
    res.status(err.statusCode || 500).json({ error: err.statusCode ? err.message : `云端胶片冲印失败: ${err.message}` });
  }
});

// Unified Resumable Async Cloud Jobs (never interrupted by mobile tab/app switching)
const JOB_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_STORED_JOBS = 16;
const cloudJobs = new Map();

const JOB_EXECUTORS = {
  spektra: executeSpektraDevelop,
  'style-transfer': executeStyleTransfer,
  'generate-copy': executeGenerateCopy,
  'generate-cover-titles': executeGenerateCoverTitles,
  cutout: executeCutout,
  'generate-poster': executeGeneratePoster
};

function pruneCloudJobs() {
  const now = Date.now();
  for (const [id, job] of cloudJobs.entries()) {
    if (now - job.updatedAt > JOB_TTL_MS && job.status !== 'running') {
      cloudJobs.delete(id);
    }
  }
  if (cloudJobs.size <= MAX_STORED_JOBS) return;
  for (const [id, job] of cloudJobs.entries()) {
    if (cloudJobs.size <= MAX_STORED_JOBS) break;
    if (job.status !== 'running') {
      cloudJobs.delete(id);
    }
  }
  while (cloudJobs.size > MAX_STORED_JOBS) {
    const oldestKey = cloudJobs.keys().next().value;
    if (!oldestKey) break;
    cloudJobs.delete(oldestKey);
  }
}

setInterval(pruneCloudJobs, 60 * 1000).unref();

app.post('/api/jobs', (req, res) => {
  const { type, payload } = req.body || {};
  const executor = JOB_EXECUTORS[type];
  if (!executor) {
    return res.status(400).json({ error: `不支持的云端任务类型: ${type || 'unknown'}` });
  }

  pruneCloudJobs();
  const jobId = crypto.randomUUID();
  const now = Date.now();
  const job = {
    id: jobId,
    type,
    status: 'running',
    createdAt: now,
    updatedAt: now,
    result: null,
    error: null
  };
  cloudJobs.set(jobId, job);

  // Release req.body/payload immediately once executor finishes so large images are GC-eligible
  const jobPayload = payload || {};
  setImmediate(async () => {
    try {
      const result = await executor(jobPayload);
      job.status = 'done';
      job.result = result;
      job.updatedAt = Date.now();
    } catch (err) {
      console.error(`[CloudJob:${type}:${jobId}] ❌ Failed:`, err);
      job.status = 'failed';
      job.error = err?.message || '云端运算失败';
      job.updatedAt = Date.now();
    }
  });

  res.status(202).json({
    jobId,
    type,
    status: 'running'
  });
});

app.get('/api/jobs/:id', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const job = cloudJobs.get(req.params.id);
  if (!job) {
    return res.status(404).json({ error: '云端任务已过期或不存在，请重新提交' });
  }
  res.json({
    jobId: job.id,
    type: job.type,
    status: job.status,
    result: job.status === 'done' ? job.result : null,
    error: job.status === 'failed' ? job.error : null,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt
  });
});

// Health check
app.get('/api/health', (req, res) => {
  res.json({ 
    status: 'ok', 
    dashscopeConfigured: !!process.env.DASHSCOPE_API_KEY,
    volcConfigured: !!process.env.VOLC_API_KEY
  });
});

// Serve static files from React build folder in production
const distPath = path.join(__dirname, '../dist');
app.use(express.static(distPath));

// For all other requests, return index.html (client-side routing)
app.get('*', (req, res) => {
  res.sendFile(path.join(distPath, 'index.html'));
});

// Start Server
app.listen(port, () => {
  console.log(`Xiaohongshu Generator backend listening at http://localhost:${port}`);
  console.log(`API Health Check: http://localhost:${port}/api/health`);
});
