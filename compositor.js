// Builds the output frame in a single WebGL pass on the GPU (the default path).
// The camera frame, the soft hair/face masks and the 3D hair layer are all
// combined in one shader, so no pixel data has to come back to the CPU
// (the normal path recolours every pixel in JavaScript and copies the 3D hair
// out of the GPU, which is what makes it slow).

const VERTEX_SHADER = `#version 300 es
void main() {
  // One triangle that covers the whole viewport.
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;
uniform sampler2D uFrame;
uniform sampler2D uHairMask;
uniform sampler2D uOccluderMask;
uniform sampler2D uHairLayer;
uniform sampler2D uPalette;
uniform vec2 uSize;
uniform vec2 uMaskTexel;
uniform float uRecolor;
uniform float uLayerOpacity;
uniform float uOcclude;
uniform float uHasLayer;
out vec4 outColor;

// Light 3x3 blur so the low-resolution masks have soft edges when scaled up.
float softMask(sampler2D mask, vec2 uv) {
  float sum = 0.0;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      float w = (x == 0 ? 2.0 : 1.0) * (y == 0 ? 2.0 : 1.0);
      sum += texture(mask, uv + vec2(float(x), float(y)) * uMaskTexel).r * w;
    }
  }
  return sum / 16.0;
}

void main() {
  // Textures are uploaded top row first, while gl_FragCoord.y counts up from the bottom.
  vec2 uv = vec2(gl_FragCoord.x / uSize.x, 1.0 - gl_FragCoord.y / uSize.y);
  vec3 color = texture(uFrame, uv).rgb;

  if (uRecolor > 0.0) {
    float hair = softMask(uHairMask, uv);
    float luminance = dot(color, vec3(0.299, 0.587, 0.114));
    float t = clamp((luminance - 0.05) / 0.78, 0.0, 1.0);
    vec3 tint = texture(uPalette, vec2(t * (255.0 / 256.0) + 0.5 / 256.0, 0.5)).rgb;
    color = mix(color, tint, hair * uRecolor);
  }

  if (uHasLayer > 0.5) {
    vec4 layer = texture(uHairLayer, uv) * uLayerOpacity; // premultiplied
    if (uOcclude > 0.5) layer *= 1.0 - softMask(uOccluderMask, uv);
    color = layer.rgb + color * (1.0 - layer.a);
  }

  outColor = vec4(color, 1.0);
}`;

function compile(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`Compositor shader compile failed: ${info}`);
  }
  return shader;
}

export class FrameCompositor {
  constructor() {
    this.canvas = new OffscreenCanvas(1, 1);
    const gl = this.canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
    });
    if (!gl) throw new Error('WebGL2 is unavailable');
    this.gl = gl;

    const program = gl.createProgram();
    const vertex = compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
    const fragment = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(`Compositor link failed: ${gl.getProgramInfoLog(program)}`);
    }
    this.program = program;
    this.uniforms = {};
    for (const name of [
      'uFrame', 'uHairMask', 'uOccluderMask', 'uHairLayer', 'uPalette', 'uSize',
      'uMaskTexel', 'uRecolor', 'uLayerOpacity', 'uOcclude', 'uHasLayer',
    ]) {
      this.uniforms[name] = gl.getUniformLocation(program, name);
    }

    this.vao = gl.createVertexArray();
    this.frameTexture = this.createTexture();
    this.hairMaskTexture = this.createTexture();
    this.occluderMaskTexture = this.createTexture();
    this.layerTexture = this.createTexture();
    this.paletteTextures = new Map();

    // 1x1 black mask for frames without segmentation.
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    this.emptyMask = this.createTexture();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 1, 1, 0, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array(1));
  }

  createTexture() {
    const gl = this.gl;
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return texture;
  }

  // 256-entry colour table for a palette function t (0..1) -> [r, g, b] (0..255).
  paletteTexture(palette) {
    let texture = this.paletteTextures.get(palette);
    if (texture) return texture;
    const gl = this.gl;
    const data = new Uint8Array(256 * 4);
    for (let i = 0; i < 256; i++) {
      const rgb = palette(i / 255);
      for (let c = 0; c < 3; c++) data[i * 4 + c] = Math.max(0, Math.min(255, Math.round(rgb[c])));
      data[i * 4 + 3] = 255;
    }
    texture = this.createTexture();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
    this.paletteTextures.set(palette, texture);
    return texture;
  }

  uploadMask(texture, mask) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, mask.width, mask.height, 0, gl.RED, gl.UNSIGNED_BYTE, mask.alpha);
  }

  bind(unit, texture, uniform) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.uniform1i(this.uniforms[uniform], unit);
  }

  /**
   * frame: ImageBitmap (camera). masks: { width, height, hair, occluders } or null.
   * recolor: 0..1 tint strength for real hair, palette: t -> [r, g, b].
   * layer: canvas with premultiplied 3D hair, or null. layerOpacity: 0..1.
   * occlude: cut the layer away where the face/skin mask is.
   * Returns an ImageBitmap of the finished frame.
   */
  render({ frame, width, height, masks, recolor, palette, layer, layerOpacity, occlude }) {
    const gl = this.gl;
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    gl.viewport(0, 0, width, height);
    gl.useProgram(this.program);

    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.bindTexture(gl.TEXTURE_2D, this.frameTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);

    let hairMask = this.emptyMask;
    let occluderMask = this.emptyMask;
    if (masks) {
      this.uploadMask(this.hairMaskTexture, { width: masks.width, height: masks.height, alpha: masks.hair });
      this.uploadMask(this.occluderMaskTexture, {
        width: masks.width,
        height: masks.height,
        alpha: masks.occluders,
      });
      hairMask = this.hairMaskTexture;
      occluderMask = this.occluderMaskTexture;
      gl.uniform2f(this.uniforms.uMaskTexel, 1 / masks.width, 1 / masks.height);
    } else {
      gl.uniform2f(this.uniforms.uMaskTexel, 1, 1);
    }

    if (layer) {
      // The hair canvases are premultiplied; keep them that way for the blend.
      gl.bindTexture(gl.TEXTURE_2D, this.layerTexture);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, layer);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    }

    this.bind(0, this.frameTexture, 'uFrame');
    this.bind(1, hairMask, 'uHairMask');
    this.bind(2, occluderMask, 'uOccluderMask');
    this.bind(3, layer ? this.layerTexture : this.emptyMask, 'uHairLayer');
    this.bind(4, this.paletteTexture(palette), 'uPalette');
    gl.uniform2f(this.uniforms.uSize, width, height);
    gl.uniform1f(this.uniforms.uRecolor, masks ? recolor : 0);
    gl.uniform1f(this.uniforms.uLayerOpacity, layerOpacity);
    gl.uniform1f(this.uniforms.uOcclude, occlude && masks ? 1 : 0);
    gl.uniform1f(this.uniforms.uHasLayer, layer ? 1 : 0);

    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
    return this.canvas.transferToImageBitmap();
  }
}
