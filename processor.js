import { FilesetResolver, ImageSegmenter, FaceLandmarker } from './vendor/vision_bundle.mjs';
import { Hair3DRenderer, measureHeadPose, PoseSmoother } from './hair3d.js';
import { SpikyHair3DRenderer } from './spikyHair3d.js';
import { FrameCompositor } from './compositor.js';

const SEG_MAX_DIM = 320;
const FULL_BLEND_STRENGTH = 0.94;
const UNDERLAY_BLEND_STRENGTH = 0.85;
// How much of each new segmentation frame to take (the rest comes from the
// previous frames). Lower = steadier masks but more trailing on fast moves.
const MASK_SMOOTHING = 0.55;
// Feathering applied to the low-resolution masks before they are scaled up.
const MASK_BLUR_PX = 0.8;

const frameCanvas = new OffscreenCanvas(1, 1);
const frameCtx = frameCanvas.getContext('2d', { willReadFrequently: true });
const maskCanvas = new OffscreenCanvas(1, 1);
const maskCtx = maskCanvas.getContext('2d', { willReadFrequently: true });
const alphaCanvas = new OffscreenCanvas(1, 1);
const alphaCtx = alphaCanvas.getContext('2d', { willReadFrequently: true });
const overlayCanvas = new OffscreenCanvas(1, 1);
const overlayCtx = overlayCanvas.getContext('2d');
const blurCanvas = new OffscreenCanvas(1, 1);
const blurCtx = blurCanvas.getContext('2d');

let segmenter = null;
let faceLandmarker = null;
let hairRenderer = null;
let spikyRenderer = null;
let compositor = null;
let hairCategoryIndex = 1;
let occluderCategories = new Set([3]);
let lastTimestamp = 0;
const poseSmoother = new PoseSmoother();
const maskHistory = { hair: null, occluders: null };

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
    // Soft per-pixel scores give smooth hairlines instead of stair-stepped edges.
    outputCategoryMask: false,
    outputConfidenceMasks: true,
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
    spikyRenderer = new SpikyHair3DRenderer();
  } catch (error) {
    console.warn('[Cam Filter] Spiky 3D hair renderer unavailable.', error);
  }

  try {
    compositor = new FrameCompositor();
  } catch (error) {
    console.warn('[Cam Filter] GPU compositing unavailable; using CPU processing.', error);
  }

  parent.postMessage(
    {
      type: 'camfilter:ready',
      has3d: !!hairRenderer,
      hasSpiky: !!spikyRenderer,
      hasGpuCompositing: !!compositor,
    },
    '*'
  );
}

// Blends this frame's mask into the running average so edges stop flickering.
function smoothMask(key, current) {
  const previous = maskHistory[key];
  if (!previous || previous.length !== current.length) {
    maskHistory[key] = current;
    return current;
  }
  for (let i = 0; i < current.length; i++) {
    previous[i] += (current[i] - previous[i]) * MASK_SMOOTHING;
  }
  return previous;
}

function toAlpha(values) {
  const alpha = new Uint8Array(values.length);
  for (let i = 0; i < values.length; i++) {
    alpha[i] = Math.max(0, Math.min(255, Math.round(values[i] * 255)));
  }
  return alpha;
}

function extractMasks(result) {
  const masks = result.confidenceMasks;
  if (!masks || !masks.length) return null;
  const hairMask = masks[hairCategoryIndex];
  if (!hairMask) return null;
  const width = hairMask.width;
  const height = hairMask.height;
  const hairRaw = Float32Array.from(hairMask.getAsFloat32Array());
  const occluderRaw = new Float32Array(width * height);
  for (const index of occluderCategories) {
    const mask = masks[index];
    if (!mask) continue;
    const values = mask.getAsFloat32Array();
    for (let i = 0; i < occluderRaw.length; i++) occluderRaw[i] += values[i];
  }
  for (let i = 0; i < occluderRaw.length; i++) {
    if (occluderRaw[i] > 1) occluderRaw[i] = 1;
  }
  return {
    width,
    height,
    hair: toAlpha(smoothMask('hair', hairRaw)),
    occluders: toAlpha(smoothMask('occluders', occluderRaw)),
  };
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

// "New" styles: bleached blonde. Dark hair is first brightened by BLEACH_TONE_GAIN
// so it lands in the yellow part of this palette; shadows stay golden brown.
const BLEACH_TONE_GAIN = 2.6;
const BLEACH_STOPS = [
  [0, [92, 66, 30]],
  [0.3, [176, 134, 54]],
  [0.65, [226, 190, 98]],
  [1, [242, 216, 132]],
];
function bleachPalette(t) {
  for (let i = 1; i < BLEACH_STOPS.length; i++) {
    const [t1, c1] = BLEACH_STOPS[i];
    if (t <= t1 || i === BLEACH_STOPS.length - 1) {
      const [t0, c0] = BLEACH_STOPS[i - 1];
      const u = Math.min(1, Math.max(0, (t - t0) / (t1 - t0)));
      return [c0[0] + (c1[0] - c0[0]) * u, c0[1] + (c1[1] - c0[1]) * u, c0[2] + (c1[2] - c0[2]) * u];
    }
  }
  return BLEACH_STOPS[BLEACH_STOPS.length - 1][1];
}
// Same palette with the tone gain applied, for the CPU fallback path.
function bleachPaletteWithGain(t) {
  return bleachPalette(1 - Math.pow(1 - t, BLEACH_TONE_GAIN));
}
const DYE_STRENGTH = 0.92;
// Dark grown-out roots next to the face (GPU path only).
const ROOT_STRENGTH = 0.85;
const ROOT_COLOR = [0.22, 0.15, 0.07];
const ROOT_RADIUS_MASK_PX = 5; // ~1 cm at a normal webcam distance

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
  drawMaskToAlphaCanvas(mask, width, height);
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

// Draws a soft mask (0-255 per pixel) into alphaCanvas at frame size: feathered
// at low resolution (cheap), then smoothly scaled up.
function drawMaskToAlphaCanvas(mask, width, height) {
  resizeCanvas(maskCanvas, mask.width, mask.height);
  const maskImage = maskCtx.createImageData(mask.width, mask.height);
  for (let i = 0, p = 3; i < mask.alpha.length; i++, p += 4) {
    maskImage.data[p] = mask.alpha[i];
  }
  maskCtx.putImageData(maskImage, 0, 0);

  resizeCanvas(blurCanvas, mask.width, mask.height);
  blurCtx.clearRect(0, 0, mask.width, mask.height);
  blurCtx.filter = `blur(${MASK_BLUR_PX}px)`;
  blurCtx.drawImage(maskCanvas, 0, 0);
  blurCtx.filter = 'none';

  resizeCanvas(alphaCanvas, width, height);
  alphaCtx.clearRect(0, 0, width, height);
  alphaCtx.imageSmoothingEnabled = true;
  alphaCtx.imageSmoothingQuality = 'high';
  alphaCtx.drawImage(blurCanvas, 0, 0, width, height);
}

function composite3DHair(width, height, glCanvas, occluders, opacity = 1) {
  frameCtx.globalAlpha = opacity;
  if (!occluders) {
    frameCtx.drawImage(glCanvas, 0, 0, width, height);
    frameCtx.globalAlpha = 1;
    return;
  }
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
  frameCtx.globalAlpha = 1;
}

const STYLES = new Set(['harry', 'newdye', 'new3d']);

// Decides how a frame should look for a style: how to recolour the real hair,
// and which 3D layers to draw. Used by both the GPU and the CPU path.
function planLook(style, width, height, pose, hairOpacity) {
  const look = {
    recolor: 0,
    palette: paletteColor,
    toneGain: 1,
    root: 0,
    layer: null,
    overlay: null,
    layerOpacity: 1,
    occlude: false,
  };

  if (style === 'newdye') {
    // Dye only: bleach the real hair, keep its shape, dark roots at the hairline.
    Object.assign(look, {
      recolor: DYE_STRENGTH,
      palette: bleachPalette,
      toneGain: BLEACH_TONE_GAIN,
      root: ROOT_STRENGTH,
    });
    return look;
  }

  if (style === 'new3d') {
    // Bleach the real hair too, so any of it showing around the wig matches.
    Object.assign(look, {
      recolor: UNDERLAY_BLEND_STRENGTH,
      palette: bleachPalette,
      toneGain: BLEACH_TONE_GAIN,
      root: ROOT_STRENGTH,
    });
    if (pose && spikyRenderer) {
      try {
        const layers = spikyRenderer.render(width, height, pose);
        look.layer = layers.main;
        look.overlay = layers.fringe;
        look.layerOpacity = hairOpacity;
        look.occlude = true;
      } catch (error) {
        console.warn('[Cam Filter] Spiky 3D hair rendering failed.', error);
      }
    }
    return look;
  }

  // Harry Hair: gold recolour that eases off as the 3D curls fade in.
  look.recolor = FULL_BLEND_STRENGTH + (UNDERLAY_BLEND_STRENGTH - FULL_BLEND_STRENGTH) * hairOpacity;
  if (pose && hairRenderer) {
    try {
      look.layer = hairRenderer.render(width, height, pose, hairOpacity);
      look.occlude = true;
    } catch (error) {
      console.warn('[Cam Filter] 3D hair rendering failed; using color filter.', error);
    }
  }
  return look;
}

// Default path: recolouring and layering happen in one GPU pass (compositor.js).
function composeOnGpu(frame, width, height, masks, look) {
  return compositor.render({
    frame,
    width,
    height,
    masks,
    recolor: look.recolor,
    palette: look.palette,
    layer: look.layer,
    layerOpacity: look.layerOpacity,
    occlude: look.occlude,
    overlay: look.overlay,
    toneGain: look.toneGain,
    root: look.root,
    rootColor: ROOT_COLOR,
    rootRadius: ROOT_RADIUS_MASK_PX,
  });
}

// Fallback when WebGL2 compositing is unavailable (slower; no root darkening).
function composeOnCpu(bitmap, width, height, masks, look) {
  resizeCanvas(frameCanvas, width, height);
  frameCtx.globalCompositeOperation = 'source-over';
  frameCtx.globalAlpha = 1;
  frameCtx.drawImage(bitmap, 0, 0, width, height);

  if (masks && look.recolor > 0) {
    const palette = look.palette === bleachPalette ? bleachPaletteWithGain : look.palette;
    applyHairColor(
      width,
      height,
      { width: masks.width, height: masks.height, alpha: masks.hair },
      look.recolor,
      palette
    );
  }
  if (look.layer) {
    if (look.occlude) composite3DHair(width, height, look.layer, masks, look.layerOpacity);
    else composite3DHair(width, height, look.layer, null, look.layerOpacity);
  }
  if (look.overlay) composite3DHair(width, height, look.overlay, null, look.layerOpacity);
  return frameCanvas.transferToImageBitmap();
}

async function processFrame(bitmap, style) {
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

  // The dye-only style needs no head tracking.
  const needsPose = style !== 'newdye';
  lastTimestamp = Math.max(lastTimestamp + 1, performance.now());
  const timestamp = lastTimestamp;
  let masks = null;
  let faceLandmarks = null;
  try {
    masks = await segmentMasks(segBitmap, timestamp);
    if (faceLandmarker && needsPose) {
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

  // Smoothed pose (shared by the 3D styles); when the face is briefly lost the
  // last pose is held and the hair fades out.
  let pose = null;
  let hairOpacity = 0;
  if (needsPose) {
    let raw = null;
    try {
      raw = faceLandmarks ? measureHeadPose(faceLandmarks, width, height) : null;
    } catch (_) {
      raw = null;
    }
    const smoothed = poseSmoother.update(raw, width, height, timestamp);
    if (smoothed) {
      pose = smoothed.pose;
      hairOpacity = smoothed.opacity;
    }
  }

  const look = planLook(style, width, height, pose, hairOpacity);

  if (compositor) {
    try {
      const output = composeOnGpu(bitmap, width, height, masks, look);
      bitmap.close();
      return output;
    } catch (error) {
      console.warn('[Cam Filter] GPU compositing failed; using CPU processing.', error);
    }
  }

  try {
    return composeOnCpu(bitmap, width, height, masks, look);
  } finally {
    bitmap.close();
  }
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
    const style = STYLES.has(data.hair) ? data.hair : 'harry';
    const output = await processFrame(bitmap, style);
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
