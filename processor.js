import { FilesetResolver, ImageSegmenter, FaceLandmarker } from './vendor/vision_bundle.mjs';
import { Hair3DRenderer, computeHeadPose } from './hair3d.js';
import { AnimeHair3DRenderer } from './animeHair3d.js';

const SEG_MAX_DIM = 320;
const FULL_BLEND_STRENGTH = 0.94;
const UNDERLAY_BLEND_STRENGTH = 0.85;

const frameCanvas = new OffscreenCanvas(1, 1);
const frameCtx = frameCanvas.getContext('2d', { willReadFrequently: true });
const maskCanvas = new OffscreenCanvas(1, 1);
const maskCtx = maskCanvas.getContext('2d', { willReadFrequently: true });
const alphaCanvas = new OffscreenCanvas(1, 1);
const alphaCtx = alphaCanvas.getContext('2d', { willReadFrequently: true });
const overlayCanvas = new OffscreenCanvas(1, 1);
const overlayCtx = overlayCanvas.getContext('2d');

let segmenter = null;
let faceLandmarker = null;
let hairRenderer = null;
let animeRenderer = null;
let hairCategoryIndex = 1;
let occluderCategories = new Set([3]);
let lastTimestamp = 0;

function resizeCanvas(canvas, width, height) {
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
}

function isSoftwareRenderer() {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    if (!gl) return true;
    const debugInfo = gl.getExtension('WEBGL_debug_renderer_info');
    const renderer = String(
      debugInfo ? gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)
    );
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /swiftshader|llvmpipe|softpipe|software|basic render/i.test(renderer);
  } catch (_) {
    return true;
  }
}

function createSegmenterOptions(delegate) {
  return {
    baseOptions: {
      modelAssetPath: new URL('./models/selfie_multiclass_256x256.tflite', import.meta.url).href,
      delegate,
    },
    runningMode: 'VIDEO',
    outputCategoryMask: true,
    outputConfidenceMasks: false,
  };
}

function createFaceLandmarkerOptions(delegate) {
  return {
    baseOptions: {
      modelAssetPath: new URL('./models/face_landmarker.task', import.meta.url).href,
      delegate,
    },
    runningMode: 'VIDEO',
    numFaces: 1,
    outputFaceBlendshapes: false,
    outputFacialTransformationMatrixes: false,
  };
}

async function init() {
  const vision = await FilesetResolver.forVisionTasks(
    new URL('./vendor/wasm', import.meta.url).href
  );
  const delegates = isSoftwareRenderer() ? ['CPU'] : ['GPU', 'CPU'];

  let lastError = null;
  for (const delegate of delegates) {
    try {
      segmenter = await ImageSegmenter.createFromOptions(vision, createSegmenterOptions(delegate));
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (!segmenter) throw lastError || new Error('Unable to create image segmenter');

  try {
    const labels = segmenter.getLabels();
    const hairIndex = labels.findIndex((label) => /hair/i.test(label));
    if (hairIndex >= 0) hairCategoryIndex = hairIndex;
    const occluderIndices = labels
      .map((label, index) => (/face|body.?skin/i.test(label) ? index : -1))
      .filter((index) => index >= 0);
    if (occluderIndices.length) occluderCategories = new Set(occluderIndices);
  } catch (_) {
    // selfie_multiclass defaults: 1 = hair, 3 = face-skin
  }

  for (const delegate of delegates) {
    try {
      faceLandmarker = await FaceLandmarker.createFromOptions(
        vision,
        createFaceLandmarkerOptions(delegate)
      );
      break;
    } catch (_) {
      // 3D hair falls back to flat coloring if the face model cannot load
    }
  }

  try {
    const texture = new Image();
    texture.src = new URL('./assets/curly-hair.png', import.meta.url).href;
    await texture.decode();
    hairRenderer = new Hair3DRenderer(texture);
  } catch (error) {
    console.warn('[Cam Filter] 3D hair renderer unavailable; using color filter.', error);
  }

  try {
    animeRenderer = await AnimeHair3DRenderer.create(
      new URL('./assets/anime_hair_19.glb', import.meta.url).href
    );
  } catch (error) {
    console.warn('[Cam Filter] Anime hair renderer unavailable.', error);
  }

  parent.postMessage(
    { type: 'camfilter:ready', has3d: !!hairRenderer, hasAnime: !!animeRenderer },
    '*'
  );
}

function extractMasks(result) {
  const categoryMask = result.categoryMask;
  if (!categoryMask) return null;
  const width = categoryMask.width;
  const height = categoryMask.height;
  const categories = categoryMask.getAsUint8Array();
  const hair = new Uint8Array(width * height);
  const occluders = new Uint8Array(width * height);
  for (let i = 0; i < categories.length; i++) {
    const category = categories[i];
    if (category === hairCategoryIndex) hair[i] = 255;
    else if (occluderCategories.has(category)) occluders[i] = 255;
  }
  return { width, height, hair, occluders };
}

function closeResultMasks(result) {
  try {
    result.categoryMask?.close?.();
  } catch (_) {
    // ignore
  }
  for (const mask of result.confidenceMasks || []) {
    try {
      mask.close?.();
    } catch (_) {
      // ignore
    }
  }
}

function segmentMasks(segBitmap, timestamp) {
  return new Promise((resolve, reject) => {
    try {
      segmenter.segmentForVideo(segBitmap, timestamp, (result) => {
        try {
          resolve(extractMasks(result));
        } catch (error) {
          reject(error);
        } finally {
          closeResultMasks(result);
        }
      });
    } catch (error) {
      reject(error);
    }
  });
}

// Silver-blue tones matching the anime hair, for real hair peeking out under the wig.
function silverPaletteColor(t) {
  return [58 + 180 * t, 62 + 182 * t, 76 + 176 * t];
}

function paletteColor(t) {
  if (t < 0.35) {
    const u = t / 0.35;
    return [52 + 84 * u, 39 + 63 * u, 20 + 28 * u];
  }
  if (t < 0.7) {
    const u = (t - 0.35) / 0.35;
    return [136 + 70 * u, 102 + 72 * u, 48 + 48 * u];
  }
  const u = (t - 0.7) / 0.3;
  return [206 + 32 * u, 174 + 44 * u, 96 + 76 * u];
}

function applyHairColor(width, height, mask, blendStrength, palette = paletteColor) {
  resizeCanvas(maskCanvas, mask.width, mask.height);
  const maskImage = maskCtx.createImageData(mask.width, mask.height);
  for (let i = 0, p = 3; i < mask.alpha.length; i++, p += 4) {
    if (mask.alpha[i]) maskImage.data[p] = 255;
  }
  maskCtx.putImageData(maskImage, 0, 0);

  resizeCanvas(alphaCanvas, width, height);
  alphaCtx.clearRect(0, 0, width, height);
  alphaCtx.imageSmoothingEnabled = true;
  alphaCtx.imageSmoothingQuality = 'high';
  alphaCtx.drawImage(maskCanvas, 0, 0, width, height);
  const alphaData = alphaCtx.getImageData(0, 0, width, height).data;

  const frameImage = frameCtx.getImageData(0, 0, width, height);
  const data = frameImage.data;
  for (let i = 0; i < data.length; i += 4) {
    const alpha = alphaData[i + 3];
    if (!alpha) continue;
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    const t = Math.min(1, Math.max(0, (luminance - 0.05) / 0.78));
    const [tr, tg, tb] = palette(t);
    const blend = (alpha / 255) * blendStrength;
    data[i] = r + (tr - r) * blend;
    data[i + 1] = g + (tg - g) * blend;
    data[i + 2] = b + (tb - b) * blend;
  }
  frameCtx.putImageData(frameImage, 0, 0);
}

function drawMaskToAlphaCanvas(mask, width, height) {
  resizeCanvas(maskCanvas, mask.width, mask.height);
  const maskImage = maskCtx.createImageData(mask.width, mask.height);
  for (let i = 0, p = 3; i < mask.alpha.length; i++, p += 4) {
    if (mask.alpha[i]) maskImage.data[p] = 255;
  }
  maskCtx.putImageData(maskImage, 0, 0);

  resizeCanvas(alphaCanvas, width, height);
  alphaCtx.clearRect(0, 0, width, height);
  alphaCtx.imageSmoothingEnabled = true;
  alphaCtx.imageSmoothingQuality = 'high';
  alphaCtx.drawImage(maskCanvas, 0, 0, width, height);
}

function composite3DHair(width, height, glCanvas, occluders) {
  drawMaskToAlphaCanvas(
    { width: occluders.width, height: occluders.height, alpha: occluders.occluders },
    width,
    height
  );

  resizeCanvas(overlayCanvas, width, height);
  overlayCtx.globalCompositeOperation = 'source-over';
  overlayCtx.globalAlpha = 1;
  overlayCtx.clearRect(0, 0, width, height);
  overlayCtx.drawImage(glCanvas, 0, 0, width, height);
  overlayCtx.globalCompositeOperation = 'destination-out';
  overlayCtx.drawImage(alphaCanvas, 0, 0);
  overlayCtx.globalCompositeOperation = 'source-over';

  frameCtx.drawImage(overlayCanvas, 0, 0, width, height);
}

async function processFrame(bitmap, hairStyle) {
  const width = bitmap.width;
  const height = bitmap.height;
  const scale = Math.min(1, SEG_MAX_DIM / Math.max(width, height));
  const segWidth = Math.max(64, Math.round(width * scale));
  const segHeight = Math.max(64, Math.round(height * scale));
  const segBitmap = await createImageBitmap(bitmap, {
    resizeWidth: segWidth,
    resizeHeight: segHeight,
    resizeQuality: 'medium',
  });

  lastTimestamp = Math.max(lastTimestamp + 1, performance.now());
  const timestamp = lastTimestamp;
  let masks = null;
  let faceLandmarks = null;
  try {
    masks = await segmentMasks(segBitmap, timestamp);
    if (faceLandmarker) {
      try {
        const faceResult = faceLandmarker.detectForVideo(segBitmap, timestamp);
        faceLandmarks = faceResult?.faceLandmarks?.[0] || null;
      } catch (_) {
        faceLandmarks = null;
      }
    }
  } finally {
    segBitmap.close();
  }

  resizeCanvas(frameCanvas, width, height);
  frameCtx.globalCompositeOperation = 'source-over';
  frameCtx.globalAlpha = 1;
  frameCtx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();

  const useAnime = hairStyle === 'anime';
  const renderer = useAnime ? animeRenderer : hairRenderer;

  let pose = null;
  if (faceLandmarks && renderer) {
    try {
      pose = computeHeadPose(faceLandmarks, width, height);
    } catch (_) {
      pose = null;
    }
  }

  if (useAnime) {
    // Without a tracked face there is no wig to draw; leave the frame untouched
    // rather than flashing the gold Harry Hair tint.
    if (pose && animeRenderer) {
      if (masks) {
        // Tint real hair silver so strands outside the wig match it.
        applyHairColor(
          width,
          height,
          { width: masks.width, height: masks.height, alpha: masks.hair },
          UNDERLAY_BLEND_STRENGTH,
          silverPaletteColor
        );
      }
      try {
        const glCanvas = animeRenderer.render(width, height, pose);
        frameCtx.drawImage(glCanvas, 0, 0, width, height);
      } catch (error) {
        console.warn('[Cam Filter] Anime hair rendering failed.', error);
      }
    }
    return frameCanvas.transferToImageBitmap();
  }

  if (masks) {
    applyHairColor(
      width,
      height,
      { width: masks.width, height: masks.height, alpha: masks.hair },
      pose ? UNDERLAY_BLEND_STRENGTH : FULL_BLEND_STRENGTH
    );
  }

  if (pose) {
    try {
      const glCanvas = hairRenderer.render(width, height, pose);
      composite3DHair(width, height, glCanvas, masks);
    } catch (error) {
      console.warn('[Cam Filter] 3D hair rendering failed; using color filter.', error);
      if (masks) {
        applyHairColor(
          width,
          height,
          { width: masks.width, height: masks.height, alpha: masks.hair },
          0.35
        );
      }
    }
  }

  return frameCanvas.transferToImageBitmap();
}

window.addEventListener('message', async (event) => {
  if (event.source !== parent) return;
  const data = event.data;
  if (!data || data.type !== 'camfilter:frame') return;

  const { seq, bitmap } = data;
  if (!segmenter || !bitmap) {
    try {
      bitmap?.close?.();
    } catch (_) {
      // ignore
    }
    return;
  }

  try {
    const hairStyle = data.hair === 'anime' ? 'anime' : 'harry';
    const output = await processFrame(bitmap, hairStyle);
    parent.postMessage({ type: 'camfilter:result', seq, bitmap: output }, '*', [output]);
  } catch (error) {
    parent.postMessage(
      { type: 'camfilter:error', seq, error: String(error?.message || error) },
      '*'
    );
  }
});

init().catch((error) => {
  parent.postMessage(
    { type: 'camfilter:error', error: String(error?.message || error) },
    '*'
  );
});
