// Renders the hair meshes from anime_hair_19.glb. The model's head mesh is drawn
// depth-only, so hair strands behind the head are hidden instead of covering the
// face. Eye, eyebrow and eyelash meshes are not used.
// Fit of the model to the tracked head. Pose units: 1 = cheek-to-cheek width
// (landmarks 234-454); origin = midpoint of those landmarks, just below eye level.
// MODEL_SCALE: model units -> pose units. Tuned on camera so the wig covers the
// whole real head including its hair (the anime cranium is narrow for its face).
// MODEL_CENTER: the model point placed on the pose origin (y = the model's eye
// line, so the fringe ends around the eyebrows). Both were checked against a
// real Meet screenshot.
const MODEL_SCALE = 4.4;
const MODEL_CENTER = [0, 1.83, -0.06];
// Mesh names in anime_hair_19.glb: Front_parts13_* are hair strands,
// Front_parts14_78 is the head/face.
const HAIR_MESH_PREFIX = 'Front_parts13';
const HEAD_MESH_PREFIX = 'Front_parts14';
// Shrink the head occluder slightly so hair lying on the scalp is never hidden by it.
const HEAD_OCCLUDER_SCALE = 0.97;

// Hair colour: brown at the roots, turning dark yellow about 1 cm out from the
// scalp. Distances are in pose units; 1 pose unit ~ 14 cm (cheek to cheek), so
// 1 cm ~ 0.07.
const ROOT_COLOR = [0.3, 0.19, 0.08];
const HAIR_COLOR = [0.7, 0.5, 0.09];
const ROOT_BROWN_UNTIL = 0.07;
const ROOT_FADE_LENGTH = 0.07;

const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function mat4Multiply(a, b) {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += a[k * 4 + row] * b[col * 4 + k];
      out[col * 4 + row] = sum;
    }
  }
  return out;
}

function mat4FromNode(node) {
  if (node.matrix) return Float32Array.from(node.matrix);
  const t = node.translation || [0, 0, 0];
  const r = node.rotation || [0, 0, 0, 1];
  const s = node.scale || [1, 1, 1];
  const [x, y, z, w] = r;
  const x2 = x + x;
  const y2 = y + y;
  const z2 = z + z;
  const xx = x * x2;
  const xy = x * y2;
  const xz = x * z2;
  const yy = y * y2;
  const yz = y * z2;
  const zz = z * z2;
  const wx = w * x2;
  const wy = w * y2;
  const wz = w * z2;
  return new Float32Array([
    (1 - (yy + zz)) * s[0], (xy + wz) * s[0], (xz - wy) * s[0], 0,
    (xy - wz) * s[1], (1 - (xx + zz)) * s[1], (yz + wx) * s[1], 0,
    (xz + wy) * s[2], (yz - wx) * s[2], (1 - (xx + yy)) * s[2], 0,
    t[0], t[1], t[2], 1,
  ]);
}

function collectMeshMatrices(json) {
  const matrices = new Map();
  const walk = (nodeIndex, parentMatrix) => {
    const node = json.nodes[nodeIndex];
    if (!node) return;
    const world = mat4Multiply(parentMatrix, mat4FromNode(node));
    if (node.mesh !== undefined) matrices.set(node.mesh, world);
    for (const child of node.children || []) walk(child, world);
  };
  const scene = json.scenes?.[json.scene ?? 0] || json.scenes?.[0];
  for (const root of scene?.nodes || []) walk(root, IDENTITY);
  return matrices;
}

function readFloatAccessor(json, bin, accessorIndex) {
  const accessor = json.accessors[accessorIndex];
  const bufferView = json.bufferViews[accessor.bufferView];
  const components = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[accessor.type];
  const componentSize = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }[
    accessor.componentType
  ];
  const stride = bufferView.byteStride || componentSize * components;
  const baseOffset = (bufferView.byteOffset || 0) + (accessor.byteOffset || 0);
  const view = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  const out = new Float32Array(accessor.count * components);
  for (let i = 0; i < accessor.count; i++) {
    for (let c = 0; c < components; c++) {
      const offset = baseOffset + i * stride + c * componentSize;
      let value = 0;
      switch (accessor.componentType) {
        case 5126:
          value = view.getFloat32(offset, true);
          break;
        case 5123:
          value = view.getUint16(offset, true);
          if (accessor.normalized) value /= 65535;
          break;
        case 5121:
          value = view.getUint8(offset);
          if (accessor.normalized) value /= 255;
          break;
        case 5122:
          value = view.getInt16(offset, true);
          if (accessor.normalized) value = Math.max(value / 32767, -1);
          break;
        case 5120:
          value = view.getInt8(offset);
          if (accessor.normalized) value = Math.max(value / 127, -1);
          break;
      }
      out[i * components + c] = value;
    }
  }
  return out;
}

function readIndices(json, bin, accessorIndex) {
  const accessor = json.accessors[accessorIndex];
  const bufferView = json.bufferViews[accessor.bufferView];
  const componentSize = { 5121: 1, 5123: 2, 5125: 4 }[accessor.componentType];
  const stride = bufferView.byteStride || componentSize;
  const baseOffset = (bufferView.byteOffset || 0) + (accessor.byteOffset || 0);
  const view = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  const out = new Uint32Array(accessor.count);
  for (let i = 0; i < accessor.count; i++) {
    const offset = baseOffset + i * stride;
    if (accessor.componentType === 5125) out[i] = view.getUint32(offset, true);
    else if (accessor.componentType === 5123) out[i] = view.getUint16(offset, true);
    else out[i] = view.getUint8(offset);
  }
  return out;
}

function parseGlb(buffer) {
  const view = new DataView(buffer);
  if (view.getUint32(0, true) !== 0x46546c67) throw new Error('Invalid GLB header');
  let offset = 12;
  let json = null;
  let bin = null;
  while (offset + 8 <= buffer.byteLength) {
    const chunkLength = view.getUint32(offset, true);
    const chunkType = view.getUint32(offset + 4, true);
    const chunkData = new Uint8Array(buffer, offset + 8, chunkLength);
    if (chunkType === 0x4e4f534a) {
      json = JSON.parse(new TextDecoder().decode(chunkData));
    } else if (chunkType === 0x004e4942) {
      bin = chunkData;
    }
    offset += 8 + chunkLength;
  }
  if (!json || !bin) throw new Error('GLB is missing JSON or BIN chunk');
  return { json, bin };
}

function buildMesh(json, bin, meshMatrices, namePrefix, shrink = 1) {
  const positions = [];
  const normals = [];
  const colors = [];
  const indices = [];
  let vertexOffset = 0;

  for (const [meshIndex, matrix] of meshMatrices) {
    const mesh = json.meshes?.[meshIndex];
    if (!mesh || !(mesh.name || '').startsWith(namePrefix)) continue;
    const primitive = mesh.primitives?.[0];
    const attributes = primitive?.attributes;
    if (!primitive || !attributes || attributes.POSITION === undefined || attributes.NORMAL === undefined) {
      continue;
    }

    const pos = readFloatAccessor(json, bin, attributes.POSITION);
    const nor = readFloatAccessor(json, bin, attributes.NORMAL);
    const vertexColor =
      attributes.COLOR_0 !== undefined ? readFloatAccessor(json, bin, attributes.COLOR_0) : null;
    const material =
      primitive.material !== undefined ? json.materials?.[primitive.material] : null;
    const baseColor = material?.pbrMetallicRoughness?.baseColorFactor || [1, 1, 1, 1];
    const indexData =
      primitive.indices !== undefined
        ? readIndices(json, bin, primitive.indices)
        : Uint32Array.from({ length: pos.length / 3 }, (_, i) => i);

    const count = pos.length / 3;
    for (let i = 0; i < count; i++) {
      const px = pos[i * 3];
      const py = pos[i * 3 + 1];
      const pz = pos[i * 3 + 2];
      const wx = matrix[0] * px + matrix[4] * py + matrix[8] * pz + matrix[12];
      const wy = matrix[1] * px + matrix[5] * py + matrix[9] * pz + matrix[13];
      const wz = matrix[2] * px + matrix[6] * py + matrix[10] * pz + matrix[14];
      positions.push(
        (wx - MODEL_CENTER[0]) * MODEL_SCALE * shrink,
        (wy - MODEL_CENTER[1]) * MODEL_SCALE * shrink,
        (wz - MODEL_CENTER[2]) * MODEL_SCALE * shrink
      );

      const nx = nor[i * 3];
      const ny = nor[i * 3 + 1];
      const nz = nor[i * 3 + 2];
      let wnx = matrix[0] * nx + matrix[4] * ny + matrix[8] * nz;
      let wny = matrix[1] * nx + matrix[5] * ny + matrix[9] * nz;
      let wnz = matrix[2] * nx + matrix[6] * ny + matrix[10] * nz;
      const len = Math.hypot(wnx, wny, wnz) || 1;
      normals.push(wnx / len, wny / len, wnz / len);

      const cr = vertexColor ? vertexColor[i * 4] : 1;
      const cg = vertexColor ? vertexColor[i * 4 + 1] : 1;
      const cb = vertexColor ? vertexColor[i * 4 + 2] : 1;
      colors.push(cr * baseColor[0], cg * baseColor[1], cb * baseColor[2]);
    }

    for (let i = 0; i < indexData.length; i++) indices.push(indexData[i] + vertexOffset);
    vertexOffset += count;
  }

  if (!vertexOffset) return null;
  const useShort = vertexOffset <= 65535;
  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    colors: new Float32Array(colors),
    indices: useShort ? new Uint16Array(indices) : new Uint32Array(indices),
    unsignedInt: !useShort,
  };
}

// Distance from each hair vertex to the nearest scalp vertex, using a grid so it
// stays fast at load time. Beyond the search radius the result is capped.
function distancesToScalp(hairPositions, scalpPositions, maxDistance) {
  const cell = maxDistance / 2;
  const key = (x, y, z) => `${x},${y},${z}`;
  const grid = new Map();
  for (let j = 0; j < scalpPositions.length; j += 3) {
    const k = key(
      Math.floor(scalpPositions[j] / cell),
      Math.floor(scalpPositions[j + 1] / cell),
      Math.floor(scalpPositions[j + 2] / cell)
    );
    let bucket = grid.get(k);
    if (!bucket) grid.set(k, (bucket = []));
    bucket.push(j);
  }
  const out = new Float32Array(hairPositions.length / 3);
  for (let i = 0; i < out.length; i++) {
    const x = hairPositions[i * 3];
    const y = hairPositions[i * 3 + 1];
    const z = hairPositions[i * 3 + 2];
    const cx = Math.floor(x / cell);
    const cy = Math.floor(y / cell);
    const cz = Math.floor(z / cell);
    let best = maxDistance * maxDistance;
    for (let dx = -2; dx <= 2; dx++) {
      for (let dy = -2; dy <= 2; dy++) {
        for (let dz = -2; dz <= 2; dz++) {
          const bucket = grid.get(key(cx + dx, cy + dy, cz + dz));
          if (!bucket) continue;
          for (const j of bucket) {
            const ex = x - scalpPositions[j];
            const ey = y - scalpPositions[j + 1];
            const ez = z - scalpPositions[j + 2];
            const d = ex * ex + ey * ey + ez * ez;
            if (d < best) best = d;
          }
        }
      }
    }
    out[i] = Math.sqrt(best);
  }
  return out;
}

// Bakes the root-to-tip colour into the hair's vertex colours.
function colorHairByRootDistance(hair, scalp) {
  const fadeEnd = ROOT_BROWN_UNTIL + ROOT_FADE_LENGTH;
  const distances = scalp
    ? distancesToScalp(hair.positions, scalp.positions, fadeEnd)
    : new Float32Array(hair.positions.length / 3).fill(fadeEnd);
  for (let i = 0; i < distances.length; i++) {
    let t = (distances[i] - ROOT_BROWN_UNTIL) / ROOT_FADE_LENGTH;
    t = Math.min(1, Math.max(0, t));
    t = t * t * (3 - 2 * t);
    for (let c = 0; c < 3; c++) {
      hair.colors[i * 3 + c] = ROOT_COLOR[c] + (HAIR_COLOR[c] - ROOT_COLOR[c]) * t;
    }
  }
}

function buildAnimeHairMeshes(buffer) {
  const { json, bin } = parseGlb(buffer);
  const meshMatrices = collectMeshMatrices(json);
  const hair = buildMesh(json, bin, meshMatrices, HAIR_MESH_PREFIX);
  if (!hair) throw new Error('No hair meshes found in GLB');
  const scalp = buildMesh(json, bin, meshMatrices, HEAD_MESH_PREFIX);
  colorHairByRootDistance(hair, scalp);
  const head = buildMesh(json, bin, meshMatrices, HEAD_MESH_PREFIX, HEAD_OCCLUDER_SCALE);
  return { hair, head };
}

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`Anime hair shader compile failed: ${info}`);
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
    throw new Error(`Anime hair program link failed: ${info}`);
  }
  return program;
}

const VERTEX_SHADER = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in vec3 aColor;
uniform mat4 uClip;
uniform mat3 uBasis;
out vec3 vNormal;
out vec3 vLocal;
out vec3 vColor;
void main() {
  gl_Position = uClip * vec4(aPos, 1.0);
  vNormal = normalize(uBasis * aNormal);
  vLocal = aPos;
  vColor = aColor;
}`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;
in vec3 vNormal;
in vec3 vLocal;
in vec3 vColor;
out vec4 outColor;
void main() {
  vec3 N = normalize(vNormal);
  if (!gl_FrontFacing) N = -N;
  vec3 L = normalize(vec3(0.25, 0.86, 0.48));
  vec3 V = vec3(0.0, 0.0, 1.0);
  vec3 H = normalize(L + V);

  float wrap = max(dot(N, L) * 0.5 + 0.5, 0.0);
  float shade = smoothstep(0.2, 0.78, wrap);
  float spec = pow(max(dot(N, H), 0.0), 22.0);
  float rim = pow(1.0 - max(dot(N, V), 0.0), 2.5);

  // Vertex colours hold the baked brown-root to dark-yellow gradient.
  vec3 base = vColor;
  vec3 color = base * mix(0.5, 1.08, shade);
  color += vec3(0.4, 0.2, 0.03) * (1.0 - shade) * 0.06;
  color += vec3(1.0, 0.9, 0.65) * spec * 0.22;
  color += vec3(0.9, 0.7, 0.3) * rim * 0.14;
  outColor = vec4(min(color, vec3(1.0)), 1.0);
}`;

export class AnimeHair3DRenderer {
  static async create(url) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Failed to load GLB (${response.status})`);
    const buffer = await response.arrayBuffer();
    return new AnimeHair3DRenderer(buildAnimeHairMeshes(buffer));
  }

  constructor({ hair, head }) {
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

    this.hair = this.upload(hair);
    this.head = head ? this.upload(head) : null;

    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.clearColor(0, 0, 0, 0);
  }

  upload(mesh) {
    const gl = this.gl;
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);

    const bufferFor = (location, data, size) => {
      const buffer = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, size, gl.FLOAT, false, 0, 0);
    };
    bufferFor(0, mesh.positions, 3);
    bufferFor(1, mesh.normals, 3);
    bufferFor(2, mesh.colors, 3);

    const indexBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);
    gl.bindVertexArray(null);

    return {
      vao,
      indexCount: mesh.indices.length,
      indexType: mesh.unsignedInt ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT,
    };
  }

  draw(part) {
    const gl = this.gl;
    gl.bindVertexArray(part.vao);
    gl.drawElements(gl.TRIANGLES, part.indexCount, part.indexType, 0);
    gl.bindVertexArray(null);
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
    if (this.head) {
      // Head goes into the depth buffer only, so it hides the hair behind it.
      gl.colorMask(false, false, false, false);
      this.draw(this.head);
      gl.colorMask(true, true, true, true);
    }
    this.draw(this.hair);
    return this.canvas;
  }
}
