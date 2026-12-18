// "New 3D": a short, messy, spiky bleached-blonde wig built in code.
// A low cap covers the scalp; a few hundred tapered spikes grow out of it,
// dark brown at the root and bleached yellow toward the tips. Spikes at the
// front form a fringe over the forehead.
//
// Coordinates use the head pose from hair3d.js: 1 unit = cheek-to-cheek width
// (~14 cm), origin = midpoint of the cheek landmarks, +y up, +z toward camera.
//
// Two layers are rendered: "main" (cap, top, sides, back), which the compositor
// cuts away where the face is, and "fringe", which is drawn over the forehead.

const CAP_CENTER = [0, 0.24, -0.06];
const CAP_RADII = [0.6, 0.71, 0.6];
// Spiral points over the whole sphere; only those above the hairline get a spike.
const SPIRAL_POINTS = 1300;
const SPIKE_SIDES = 5;
const SPIKE_RINGS = 3;

// Colours (linear 0..1), taken from bleached hair with grown-out roots.
const ROOT_COLOR = [0.24, 0.16, 0.07];
const MID_COLOR = [0.84, 0.66, 0.24];
const TIP_COLOR = [0.95, 0.84, 0.48];
const CAP_COLOR = [0.34, 0.24, 0.1];

// Deterministic random numbers so the wig looks the same every time.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const normalize = (a) => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
const mix3 = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const smoothstep = (e0, e1, x) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

// Lowest point the hair reaches at a given direction around the head:
// above the forehead at the front, down to the nape at the back.
function hairlineY(dz) {
  return 0.53 - 0.62 * smoothstep(0.75, -0.55, dz);
}

function capPoint(dir) {
  return [
    CAP_CENTER[0] + dir[0] * CAP_RADII[0],
    CAP_CENTER[1] + dir[1] * CAP_RADII[1],
    CAP_CENTER[2] + dir[2] * CAP_RADII[2],
  ];
}

function capNormal(dir) {
  return normalize([dir[0] / CAP_RADII[0], dir[1] / CAP_RADII[1], dir[2] / CAP_RADII[2]]);
}

function spikeColor(s) {
  if (s < 0.3) return mix3(ROOT_COLOR, MID_COLOR, smoothstep(0.02, 0.3, s));
  return mix3(MID_COLOR, TIP_COLOR, smoothstep(0.45, 1, s));
}

function buildSpikyHair() {
  const positions = [];
  const normals = [];
  const colors = [];
  const mainIndices = [];
  const fringeIndices = [];
  const vertex = (p, n, c) => {
    positions.push(p[0], p[1], p[2]);
    normals.push(n[0], n[1], n[2]);
    colors.push(c[0], c[1], c[2]);
    return positions.length / 3 - 1;
  };

  // --- Cap: an ellipsoid shell above the hairline (dark, mostly seen between spikes).
  const LAT = 28;
  const LON = 48;
  const capRows = [];
  for (let i = 0; i <= LAT; i++) {
    const theta = (i / LAT) * Math.PI;
    const row = [];
    for (let j = 0; j <= LON; j++) {
      const phi = (j / LON) * Math.PI * 2;
      const dir = [Math.sin(theta) * Math.sin(phi), Math.cos(theta), Math.sin(theta) * Math.cos(phi)];
      const p = capPoint(dir);
      row.push({ index: vertex(p, capNormal(dir), CAP_COLOR), keep: p[1] >= hairlineY(dir[2]) - 0.02 });
    }
    capRows.push(row);
  }
  for (let i = 0; i < LAT; i++) {
    for (let j = 0; j < LON; j++) {
      const a = capRows[i][j];
      const b = capRows[i + 1][j];
      const c = capRows[i + 1][j + 1];
      const d = capRows[i][j + 1];
      if (a.keep && b.keep && c.keep && d.keep) {
        mainIndices.push(a.index, b.index, c.index, a.index, c.index, d.index);
      }
    }
  }

  // --- Spikes, spread evenly over the cap with a golden-angle spiral.
  const random = mulberry32(20261218);
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let k = 0; k < SPIRAL_POINTS; k++) {
    const y = 1 - (k / (SPIRAL_POINTS - 1)) * 2;
    const r = Math.sqrt(1 - y * y);
    const dir = [Math.sin(golden * k) * r, y, Math.cos(golden * k) * r];
    const base = capPoint(dir);
    if (base[1] < hairlineY(dir[2])) continue;

    const normal = capNormal(dir);
    const front = smoothstep(0.35, 0.8, dir[2]);
    const isFringe = dir[2] > 0.5 && base[1] < 0.79;
    // Messy "combed forward" look: front hair falls forward and down over the
    // forehead, the top leans forward, sides and back fall down.
    // Tufts lie close to the head (small outward component) so the hair reads as
    // a textured mass rather than needles; the tips lift a little for messiness.
    const comb = [0, -0.55 - 0.45 * front, 0.3 + 0.45 * front];
    const jitter = [random() - 0.5, random() - 0.5, random() - 0.5];
    const lift = isFringe ? 0.3 : 0.38 + 0.25 * random();
    const along = normalize(add(add(scale(normal, lift), comb), scale(jitter, 0.55)));
    // Fringe ends around the eyebrows; hair over the ears/sides stays short.
    const sideShort = 1 - 0.45 * smoothstep(0.42, 0.12, base[1]) * (1 - front);
    const length = ((isFringe ? 0.17 : 0.15) + random() * (isFringe ? 0.08 : 0.1)) * sideShort;
    const radius = 0.045 + random() * 0.03;
    const droop = [0, -(isFringe ? 0.06 : 0.035), 0];

    // A frame around the spike for its cross-section.
    const helper = Math.abs(along[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    const u = normalize(cross(along, helper));
    const v = cross(along, u);
    const twist = random() * Math.PI * 2;
    const start = add(base, scale(normal, -0.03)); // root sits just inside the cap

    const target = isFringe ? fringeIndices : mainIndices;
    const rings = [];
    for (let ring = 0; ring < SPIKE_RINGS; ring++) {
      const s = ring / SPIKE_RINGS;
      const center = add(add(start, scale(along, length * s)), scale(droop, s * s));
      // Flattened, slowly tapering tufts (wide side along u).
      const ringRadius = radius * (1 - s * 0.7);
      const color = spikeColor(s);
      const ids = [];
      for (let side = 0; side < SPIKE_SIDES; side++) {
        const angle = twist + (side / SPIKE_SIDES) * Math.PI * 2;
        const offset = add(scale(u, Math.cos(angle)), scale(v, Math.sin(angle)));
        // Lean the normal a little toward the tip so the spike shades like a cone.
        const n = normalize(add(offset, scale(along, 0.35)));
        const flat = add(scale(u, Math.cos(angle)), scale(v, Math.sin(angle) * 0.45));
        ids.push(vertex(add(center, scale(flat, ringRadius)), n, color));
      }
      rings.push(ids);
    }
    const tipPoint = add(add(start, scale(along, length)), droop);
    const tip = vertex(tipPoint, along, spikeColor(1));

    for (let ring = 0; ring < SPIKE_RINGS - 1; ring++) {
      for (let side = 0; side < SPIKE_SIDES; side++) {
        const next = (side + 1) % SPIKE_SIDES;
        const a = rings[ring][side];
        const b = rings[ring][next];
        const c = rings[ring + 1][next];
        const d = rings[ring + 1][side];
        target.push(a, b, c, a, c, d);
      }
    }
    const last = rings[SPIKE_RINGS - 1];
    for (let side = 0; side < SPIKE_SIDES; side++) {
      target.push(last[side], last[(side + 1) % SPIKE_SIDES], tip);
    }
  }

  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    colors: new Float32Array(colors),
    mainIndices: new Uint16Array(mainIndices),
    fringeIndices: new Uint16Array(fringeIndices),
  };
}

const VERTEX_SHADER = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in vec3 aColor;
uniform mat4 uClip;
uniform mat3 uBasis;
out vec3 vNormal;
out vec3 vColor;
void main() {
  gl_Position = uClip * vec4(aPos, 1.0);
  vNormal = normalize(uBasis * aNormal);
  vColor = aColor;
}`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;
in vec3 vNormal;
in vec3 vColor;
out vec4 outColor;
void main() {
  vec3 N = normalize(vNormal);
  if (!gl_FrontFacing) N = -N;
  vec3 L = normalize(vec3(0.3, 0.85, 0.45));
  vec3 V = vec3(0.0, 0.0, 1.0);
  vec3 H = normalize(L + V);
  float wrap = max(dot(N, L) * 0.5 + 0.5, 0.0);
  float spec = pow(max(dot(N, H), 0.0), 18.0);
  float rim = pow(1.0 - max(dot(N, V), 0.0), 2.5);
  vec3 color = vColor * mix(0.45, 1.08, wrap);
  color += vec3(1.0, 0.93, 0.72) * spec * 0.18;
  color += vec3(0.9, 0.75, 0.4) * rim * 0.1;
  outColor = vec4(min(color, vec3(1.0)), 1.0);
}`;

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`Spiky hair shader compile failed: ${info}`);
  }
  return shader;
}

// One WebGL canvas drawing one subset (main or fringe) of the shared geometry.
class SpikyLayer {
  constructor(mesh, indices) {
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

    const program = gl.createProgram();
    const vertex = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
    const fragment = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(`Spiky hair program link failed: ${gl.getProgramInfoLog(program)}`);
    }
    this.program = program;
    this.uClip = gl.getUniformLocation(program, 'uClip');
    this.uBasis = gl.getUniformLocation(program, 'uBasis');

    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    const bufferFor = (location, data) => {
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, 3, gl.FLOAT, false, 0, 0);
    };
    bufferFor(0, mesh.positions);
    bufferFor(1, mesh.normals);
    bufferFor(2, mesh.colors);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    this.indexCount = indices.length;
    gl.bindVertexArray(null);

    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
  }

  render(width, height, pose) {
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
    gl.bindVertexArray(this.vao);
    gl.drawElements(gl.TRIANGLES, this.indexCount, gl.UNSIGNED_SHORT, 0);
    gl.bindVertexArray(null);
    return this.canvas;
  }
}

export class SpikyHair3DRenderer {
  constructor() {
    const mesh = buildSpikyHair();
    this.main = new SpikyLayer(mesh, mesh.mainIndices);
    this.fringe = new SpikyLayer(mesh, mesh.fringeIndices);
  }

  // Returns { main, fringe } canvases (premultiplied RGBA).
  render(width, height, pose) {
    return {
      main: this.main.render(width, height, pose),
      fringe: this.fringe.render(width, height, pose),
    };
  }
}

export { buildSpikyHair };
