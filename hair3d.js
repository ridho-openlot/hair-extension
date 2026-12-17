const HAIR_CENTER = [0, 0.19, -0.06];
const HAIR_RADII = [0.62, 0.73, 0.61];
const SHELL_DETAIL = 4;

function createIcosphere(detail) {
  const t = (1 + Math.sqrt(5)) / 2;
  const positions = [
    [-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0],
    [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t],
    [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1],
  ].map(([x, y, z]) => {
    const len = Math.hypot(x, y, z);
    return [x / len, y / len, z / len];
  });
  let faces = [
    [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
    [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
    [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
    [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
  ];

  const midpointCache = new Map();
  const midpoint = (a, b) => {
    const key = a < b ? `${a}:${b}` : `${b}:${a}`;
    const cached = midpointCache.get(key);
    if (cached !== undefined) return cached;
    const pa = positions[a];
    const pb = positions[b];
    const mx = pa[0] + pb[0];
    const my = pa[1] + pb[1];
    const mz = pa[2] + pb[2];
    const len = Math.hypot(mx, my, mz);
    const index = positions.length;
    positions.push([mx / len, my / len, mz / len]);
    midpointCache.set(key, index);
    return index;
  };

  for (let d = 0; d < detail; d++) {
    const next = [];
    for (const [a, b, c] of faces) {
      const ab = midpoint(a, b);
      const bc = midpoint(b, c);
      const ca = midpoint(c, a);
      next.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]);
    }
    faces = next;
  }

  return { positions, faces };
}

function buildHairShell() {
  const sphere = createIcosphere(SHELL_DETAIL);
  const positions = new Float32Array(sphere.positions.length * 3);
  const normals = new Float32Array(sphere.positions.length * 3);

  for (let i = 0; i < sphere.positions.length; i++) {
    const [dx, dy, dz] = sphere.positions[i];
    // Soft lobes break up the round helmet silhouette so the hair reads as curly volume.
    const lump =
      1 +
      0.052 *
        Math.sin(dx * 6.5 + dy * 4.2) *
        Math.sin(dy * 7.5 + dz * 5.3) +
      0.03 * Math.sin(dz * 12.0 + dx * 9.0) +
      0.018 * Math.sin(dx * 18.0 + dy * 15.0);
    positions[i * 3] = HAIR_CENTER[0] + dx * HAIR_RADII[0] * lump;
    positions[i * 3 + 1] = HAIR_CENTER[1] + dy * HAIR_RADII[1] * lump;
    positions[i * 3 + 2] = HAIR_CENTER[2] + dz * HAIR_RADII[2] * lump;

    let nx = dx / HAIR_RADII[0];
    let ny = dy / HAIR_RADII[1];
    let nz = dz / HAIR_RADII[2];
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len;
    ny /= len;
    nz /= len;
    normals[i * 3] = nx;
    normals[i * 3 + 1] = ny;
    normals[i * 3 + 2] = nz;
  }

  const indices = new Uint16Array(sphere.faces.length * 3);
  for (let i = 0; i < sphere.faces.length; i++) {
    const [a, b, c] = sphere.faces[i];
    const pa = [positions[a * 3], positions[a * 3 + 1], positions[a * 3 + 2]];
    const pb = [positions[b * 3], positions[b * 3 + 1], positions[b * 3 + 2]];
    const pc = [positions[c * 3], positions[c * 3 + 1], positions[c * 3 + 2]];
    const ab = [pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]];
    const ac = [pc[0] - pa[0], pc[1] - pa[1], pc[2] - pa[2]];
    const cx = ab[1] * ac[2] - ab[2] * ac[1];
    const cy = ab[2] * ac[0] - ab[0] * ac[2];
    const cz = ab[0] * ac[1] - ab[1] * ac[0];
    const nx = normals[a * 3] + normals[b * 3] + normals[c * 3];
    const ny = normals[a * 3 + 1] + normals[b * 3 + 1] + normals[c * 3 + 1];
    const nz = normals[a * 3 + 2] + normals[b * 3 + 2] + normals[c * 3 + 2];
    if (cx * nx + cy * ny + cz * nz < 0) {
      indices[i * 3] = a;
      indices[i * 3 + 1] = c;
      indices[i * 3 + 2] = b;
    } else {
      indices[i * 3] = a;
      indices[i * 3 + 1] = b;
      indices[i * 3 + 2] = c;
    }
  }

  return { positions, normals, indices };
}

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`Hair shader compile failed: ${info}`);
  }
  return shader;
}

function createProgram(gl, vertexSource, fragmentSource) {
  const vertex = compileShader(gl, gl.VERTEX_SHADER, vertexSource);
  const fragment = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
  const program = gl.createProgram();
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(program);
    gl.deleteProgram(program);
    throw new Error(`Hair program link failed: ${info}`);
  }
  return program;
}

const VERTEX_SHADER = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNormal;
uniform mat4 uClip;
uniform mat3 uBasis;
out vec3 vNormal;
out vec3 vLocal;
out vec3 vLocalNormal;
void main() {
  gl_Position = uClip * vec4(aPos, 1.0);
  vNormal = normalize(uBasis * aNormal);
  vLocal = aPos;
  vLocalNormal = aNormal;
}`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;
in vec3 vNormal;
in vec3 vLocal;
in vec3 vLocalNormal;
uniform sampler2D uTexture;
uniform float uOpacity;
uniform float uInterior;
out vec4 outColor;

void main() {
  // Fade out the underside of the cap so it ends softly at the nape / temples.
  float minY = mix(-0.2, 0.08, smoothstep(-0.25, 0.5, vLocal.z));
  float bottomFade = smoothstep(minY, minY + 0.1, vLocal.y);
  if (bottomFade <= 0.0) discard;

  vec3 N = normalize(vNormal);
  if (uInterior > 0.5) N = -N;
  vec3 L = normalize(vec3(0.32, 0.8, 0.5));
  vec3 V = vec3(0.0, 0.0, 1.0);
  vec3 H = normalize(L + V);

  // Triplanar projection of the curly strand texture over the 3D hair cap.
  vec3 an = abs(normalize(vLocalNormal));
  vec3 weights = pow(an, vec3(4.0));
  weights /= (weights.x + weights.y + weights.z);
  float scale = 1.08;
  vec3 colX = texture(uTexture, vLocal.zy * scale).rgb;
  vec3 colY = texture(uTexture, vLocal.xz * scale + vec2(0.17, 0.31)).rgb;
  vec3 colZ = texture(uTexture, vLocal.xy * scale + vec2(0.43, 0.09)).rgb;
  vec3 base = colX * weights.x + colY * weights.y + colZ * weights.z;

  float wrap = max(dot(N, L) * 0.5 + 0.5, 0.0);
  float spec = pow(max(dot(N, H), 0.0), 14.0);

  vec3 color = base * (0.58 + 0.6 * wrap);
  // Darker roots toward the hairline and crown, brighter bleached top/front.
  color *= mix(0.76, 1.06, smoothstep(-0.18, 0.86, vLocal.y));
  color *= mix(0.84, 1.06, smoothstep(-0.1, 0.95, N.y));
  color += vec3(1.0, 0.94, 0.8) * spec * 0.16;
  // The inside of the cap (seen past the face, at the nape) sits in shadow.
  color *= mix(1.0, 0.5, uInterior);

  // Soft, wispy silhouette: toward the outline only the bright curl strands stay
  // opaque, so the edge breaks up into curls instead of a hard helmet line.
  float strand = dot(base, vec3(0.299, 0.587, 0.114));
  float facing = abs(N.z);
  float edge = smoothstep(0.02, 0.42, facing + (strand - 0.5) * 0.55);
  float alpha = edge * bottomFade * uOpacity;
  if (alpha < 0.004) discard;
  outColor = vec4(min(color, vec3(1.0)) * alpha, alpha);
}`;

function normalize3(v) {
  const len = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / len, v[1] / len, v[2] / len];
}

function cross3(a, b) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

// Left/right landmark pairs around the face outline. Averaging several pairs gives
// a much steadier left-right axis and head width than the two cheek points alone.
const SIDE_PAIRS = [
  [234, 454],
  [127, 356],
  [93, 323],
  [132, 361],
];
// Top/bottom pairs along the face's vertical midline.
const MIDLINE_PAIRS = [
  [10, 152],
  [151, 199],
  [9, 200],
];

// Raw head pose in pixel units: anchor (mid-face), right/up axes, and head width.
function measureHeadPose(landmarks, width, height) {
  if (!landmarks || landmarks.length < 455) return null;
  const point = (index) => {
    const p = landmarks[index];
    return [p.x * width, (1 - p.y) * height, -p.z * width];
  };

  const right = [0, 0, 0];
  for (const [l, r] of SIDE_PAIRS) {
    const a = point(l);
    const b = point(r);
    right[0] += b[0] - a[0];
    right[1] += b[1] - a[1];
    right[2] += b[2] - a[2];
  }
  // Anchor and size stay on the cheek line the hair geometry was fitted to;
  // PoseSmoother takes out their frame-to-frame jitter.
  const cheekLeft = point(234);
  const cheekRight = point(454);
  const anchor = [(cheekLeft[0] + cheekRight[0]) / 2, (cheekLeft[1] + cheekRight[1]) / 2];
  const scale = Math.hypot(
    cheekRight[0] - cheekLeft[0],
    cheekRight[1] - cheekLeft[1],
    cheekRight[2] - cheekLeft[2]
  );

  const up = [0, 0, 0];
  for (const [top, bottom] of MIDLINE_PAIRS) {
    const a = point(top);
    const b = point(bottom);
    up[0] += a[0] - b[0];
    up[1] += a[1] - b[1];
    up[2] += a[2] - b[2];
  }

  if (!Number.isFinite(scale) || scale < 4) return null;
  return { anchor, right: normalize3(right), up: normalize3(up), scale };
}

// Turns a (possibly smoothed) raw pose into the matrices the renderer uses.
function buildHeadPose(raw, width, height) {
  if (!raw) return null;
  const R = normalize3(raw.right);
  let F = normalize3(cross3(R, normalize3(raw.up)));
  if (F[2] < 0) F = [-F[0], -F[1], -F[2]];
  const U = normalize3(cross3(F, R));
  const scale = raw.scale;
  const [anchorX, anchorY] = raw.anchor;
  const ax = (2 * scale) / width;
  const ay = (2 * scale) / height;
  const cx = (2 * anchorX) / width - 1;
  const cy = (2 * anchorY) / height - 1;

  return {
    clip: new Float32Array([
      ax * R[0], ay * R[1], -0.25 * R[2], 0,
      ax * U[0], ay * U[1], -0.25 * U[2], 0,
      ax * F[0], ay * F[1], -0.25 * F[2], 0,
      cx, cy, 0, 1,
    ]),
    basis: new Float32Array([
      R[0], R[1], R[2],
      U[0], U[1], U[2],
      F[0], F[1], F[2],
    ]),
  };
}

function computeHeadPose(landmarks, width, height) {
  return buildHeadPose(measureHeadPose(landmarks, width, height), width, height);
}

// One-Euro filter: heavy smoothing when the head is still (kills jitter),
// light smoothing when it moves fast (keeps lag low).
class OneEuroFilter {
  constructor(minCutoff, beta, derivativeCutoff = 1.0) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.derivativeCutoff = derivativeCutoff;
    this.value = null;
    this.derivative = 0;
  }

  static alpha(cutoff, dt) {
    const tau = 1 / (2 * Math.PI * cutoff);
    return 1 / (1 + tau / dt);
  }

  filter(x, dt) {
    if (this.value === null) {
      this.value = x;
      return x;
    }
    const dx = (x - this.value) / dt;
    const ad = OneEuroFilter.alpha(this.derivativeCutoff, dt);
    this.derivative += ad * (dx - this.derivative);
    const cutoff = this.minCutoff + this.beta * Math.abs(this.derivative);
    this.value += OneEuroFilter.alpha(cutoff, dt) * (x - this.value);
    return this.value;
  }
}

// Smooths raw head poses over time, holds the last pose briefly when the face is
// lost, and fades the hair in and out instead of letting it pop.
const HOLD_MS = 600;
const FADE_IN_MS = 180;
const FADE_OUT_MS = 260;

class PoseSmoother {
  constructor() {
    this.reset();
  }

  reset() {
    // Position/size are in pixels, so their speed-sensitivity (beta) is small;
    // axes are unit vectors, so theirs is larger.
    this.position = [0, 1].map(() => new OneEuroFilter(1.0, 0.007));
    this.scale = new OneEuroFilter(0.8, 0.004);
    this.right = [0, 1, 2].map(() => new OneEuroFilter(1.2, 0.6));
    this.up = [0, 1, 2].map(() => new OneEuroFilter(1.2, 0.6));
    this.last = null;
    this.lastSeen = -Infinity;
    this.lastTime = null;
    this.opacity = 0;
    this.size = null;
  }

  // raw: measureHeadPose() result or null. Returns { pose, opacity } or null.
  update(raw, width, height, timeMs) {
    if (!this.size || this.size[0] !== width || this.size[1] !== height) {
      this.reset();
      this.size = [width, height];
    }
    const dt = this.lastTime === null ? 1 / 30 : Math.max(1e-3, (timeMs - this.lastTime) / 1000);
    this.lastTime = timeMs;

    if (raw) {
      if (timeMs - this.lastSeen > HOLD_MS) {
        // Face came back after a long gap: start fresh instead of sliding over.
        const opacity = this.opacity;
        this.reset();
        this.size = [width, height];
        this.opacity = opacity;
        this.lastTime = timeMs;
      }
      this.lastSeen = timeMs;
      this.last = {
        anchor: raw.anchor.map((v, i) => this.position[i].filter(v, dt)),
        scale: this.scale.filter(raw.scale, dt),
        right: raw.right.map((v, i) => this.right[i].filter(v, dt)),
        up: raw.up.map((v, i) => this.up[i].filter(v, dt)),
      };
      this.opacity = Math.min(1, this.opacity + (dt * 1000) / FADE_IN_MS);
    } else {
      this.opacity = Math.max(0, this.opacity - (dt * 1000) / FADE_OUT_MS);
      if (timeMs - this.lastSeen > HOLD_MS) this.opacity = 0;
    }

    if (!this.last || this.opacity <= 0) return null;
    return { pose: buildHeadPose(this.last, width, height), opacity: this.opacity };
  }
}

export class Hair3DRenderer {
  constructor(textureImage) {
    this.canvas = document.createElement('canvas');
    const gl = this.canvas.getContext('webgl2', {
      alpha: true,
      antialias: true,
      depth: true,
      premultipliedAlpha: true,
      preserveDrawingBuffer: true,
    });
    if (!gl) throw new Error('WebGL2 is unavailable');
    this.gl = gl;

    this.program = createProgram(gl, VERTEX_SHADER, FRAGMENT_SHADER);
    this.uClip = gl.getUniformLocation(this.program, 'uClip');
    this.uBasis = gl.getUniformLocation(this.program, 'uBasis');
    this.uTexture = gl.getUniformLocation(this.program, 'uTexture');
    this.uOpacity = gl.getUniformLocation(this.program, 'uOpacity');
    this.uInterior = gl.getUniformLocation(this.program, 'uInterior');

    this.texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, textureImage);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);

    const shell = buildHairShell();
    this.indexCount = shell.indices.length;

    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);

    const positionBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, shell.positions, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);

    const normalBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, normalBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, shell.normals, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);

    const indexBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, shell.indices, gl.STATIC_DRAW);

    gl.bindVertexArray(null);
    // Premultiplied-alpha blending so the soft hair edges composite cleanly.
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.enable(gl.CULL_FACE);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.clearColor(0, 0, 0, 0);
  }

  render(width, height, pose, opacity = 1) {
    const gl = this.gl;
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    gl.viewport(0, 0, width, height);
    gl.clearColor(0, 0, 0, 0);
    gl.clearDepth(1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.useProgram(this.program);
    gl.uniformMatrix4fv(this.uClip, false, pose.clip);
    gl.uniformMatrix3fv(this.uBasis, false, pose.basis);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.uniform1i(this.uTexture, 0);
    gl.uniform1f(this.uOpacity, opacity);
    gl.bindVertexArray(this.vao);
    // Back faces first (the shaded inside of the cap), then the outside over them.
    gl.cullFace(gl.FRONT);
    gl.uniform1f(this.uInterior, 1);
    gl.drawElements(gl.TRIANGLES, this.indexCount, gl.UNSIGNED_SHORT, 0);
    gl.cullFace(gl.BACK);
    gl.uniform1f(this.uInterior, 0);
    gl.drawElements(gl.TRIANGLES, this.indexCount, gl.UNSIGNED_SHORT, 0);
    gl.bindVertexArray(null);
    return this.canvas;
  }
}

export { computeHeadPose, measureHeadPose, buildHeadPose, PoseSmoother };
