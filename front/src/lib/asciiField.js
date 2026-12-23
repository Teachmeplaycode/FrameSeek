// The ground of the homepage: a page of film cut into upright slices and printed with characters.
// Flat geometry only, one character per cell, faint. lib/backdrop.js says which slice is being read
// and how far the next page has been written; this file draws it in one pass of WebGL2.
const GLYPHS = " .:-=+*#%@/\\|_01oxO<>[]^~'\"" // the first ten run from light to dark
const N = GLYPHS.length
const code = (ch) => `${GLYPHS.indexOf(ch)}.0`
export const MOST = 40 // slices
export const PAGES = 7

const VERTEX = `#version 300 es
void main() { gl_Position = vec4(vec2((gl_VertexID << 1) & 2, gl_VertexID & 2) * 2.0 - 1.0, 0.0, 1.0); }`

const FIELD = `#version 300 es
precision highp float;
uniform sampler2D uGlyphs;
uniform sampler2D uMask;        // where words stand: the pattern makes room for them
uniform vec2 uRes;              // device pixels
uniform vec2 uCell;             // device pixels per character
uniform vec2 uCentre;           // 0 to 1: the middle of the geometry
uniform float uUnit;            // device pixels
uniform float uWide;            // characters per slice, the last one stays empty
uniform int uFrom;
uniform int uTo;
uniform vec4 uSlice[${MOST}];   // written so far 0..1, being read 0..1, read a moment ago 0..1
uniform float uTick;
uniform float uStrength;
uniform float uFill;            // ground of the slice that is being read
uniform vec3 uInk;
uniform vec3 uHot[3];
out vec4 colour;

float hash(vec2 p) {
  uvec2 q = uvec2(ivec2(p) + 4096) * uvec2(1597334673u, 3812015801u);
  uint n = (q.x ^ q.y) * 1597334673u;
  return (float(n >> 8) + 0.5) / 16777216.0;
}
float box(vec2 p, vec2 b, float r) { vec2 q = abs(p) - b + r; return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r; }
float glyph(float k, vec2 c) { return texture(uGlyphs, vec2((k + c.x) / ${N}.0, c.y)).r; }

// Textures: which character stands in cell i.
float up(vec2 i) { return mod(i.x + i.y, 4.0) < 1.0 ? ${code('/')} : 0.0; }
float down(vec2 i) { return mod(i.x - i.y, 4.0) < 1.0 ? ${code('\\')} : 0.0; }
float dots(vec2 i) { return mod(i.x, 3.0) < 1.0 && mod(i.y, 2.0) < 1.0 ? ${code('.')} : 0.0; }
float rows(vec2 i) { return mod(i.y, 2.0) < 1.0 ? ${code('=')} : 0.0; }
float posts(vec2 i) { return mod(i.x, 2.0) < 1.0 ? ${code('|')} : 0.0; }
float marks(vec2 i) { return mod(i.x, 6.0) < 1.0 && mod(i.y, 3.0) < 1.0 ? ${code('+')} : 0.0; }
float checks(vec2 i) { return mod(floor(i.x * 0.5) + i.y, 2.0) < 1.0 ? ${code('#')} : 0.0; }

// The pages. q: units from the middle; i: cell. Returns the character and how strongly it is printed.
vec2 page(int k, vec2 q, vec2 i) {
  if (k < 0) return vec2(0.0); // nothing written yet
  if (k == 0) { // play
    float r = floor((q.x + 0.9 - abs(q.y)) / 0.34);
    return mod(r, 2.0) < 1.0 ? vec2(q.y < 0.0 ? down(i) : up(i), 1.0) : vec2(dots(i), 0.7);
  }
  if (k == 1) { // record
    float d = length(q);
    if (abs(d - 1.34) < 0.016) return vec2(${code('+')}, 1.0);
    if (d < 0.32) return vec2(checks(i), 0.9);
    if (d < 0.64) return vec2(dots(i), 0.9);
    if (d < 1.06) return vec2(up(i), 1.0);
    return vec2(marks(i), 0.7);
  }
  if (k == 2) { // a lattice
    vec2 t = floor(q / 0.5), f = fract(q / 0.5) - 0.5;
    bool on = mod(t.x + t.y, 2.0) < 1.0;
    float d = length(on ? f + 0.5 : f - vec2(0.5, -0.5));
    return d < 1.0 && d > 0.66 ? vec2(on ? up(i) : down(i), 1.0) : vec2(dots(i), 0.7);
  }
  if (k == 3) { // stop
    vec2 a = abs(q);
    float r = floor(max(a.x, a.y) / 0.22);
    if (r < 1.0) return vec2(checks(i), 0.9);
    if (mod(r, 2.0) < 1.0) return a.x > a.y ? vec2(posts(i), 0.8) : vec2(rows(i), 0.9);
    return vec2(dots(i), 0.7);
  }
  if (k == 4) { // columns
    float s = floor(i.x / uWide);
    float y = q.y + 0.18 * sin(s * 1.7), h = 0.34 + 0.4 * abs(sin(s * 0.72 + 0.5));
    if (abs(y) < h) { float t = mod(s, 4.0); return vec2(t < 1.0 ? up(i) : t < 2.0 ? rows(i) : t < 3.0 ? down(i) : checks(i), t > 2.5 ? 0.8 : 1.0); }
    return vec2(dots(i), 0.7);
  }
  if (k == 5) { // two arcs
    float a = length(q - vec2(0.0, -2.15)), b = length(q - vec2(0.0, 2.15));
    if (abs(a - 1.95) < 0.022 || abs(b - 1.95) < 0.022) return vec2(${code('+')}, 1.0);
    if (a < 1.72 || b < 1.72) return vec2(a < 1.72 ? down(i) : up(i), 0.9);
    if (a > 1.95 && b > 1.95) return vec2(abs(q.y) < 0.05 && mod(i.x, 2.0) < 1.0 ? ${code('-')} : dots(i), 0.8);
    return vec2(0.0);
  }
  // tiles that join corner to corner
  vec2 g = q / 0.62, t = floor(g);
  float d = 1e3;
  for (int x = -1; x <= 1; x++) for (int y = -1; y <= 1; y++) {
    vec2 m = t + vec2(x, y);
    if (mod(m.x + m.y, 2.0) > 0.5) continue;
    d = min(d, box(g - m - 0.5, vec2(0.47), 0.2));
    if (hash(m) > 0.4) { vec2 e = g - m - 1.0; d = min(d, box(vec2(e.x + e.y, e.x - e.y) * 0.7071, vec2(0.3, 0.17), 0.02)); }
  }
  return d < 0.0 ? vec2(up(i), 1.0) : vec2(dots(i), 0.6);
}

void main() {
  vec2 p = vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y);
  vec2 id = floor(p / uCell);
  float s = floor(id.x / uWide);
  vec4 now = uSlice[int(min(s, ${MOST - 1}.0))];
  vec2 q = ((id + 0.5) * uCell - uCentre * uRes) / uUnit;
  float n = ceil(uRes.y / uCell.y);
  float edge = now.x * (n + 6.0) - 3.0;       // the row that is being written
  vec2 i = id + vec2(0.0, now.y > 0.5 ? uTick : 0.0);
  vec2 g = id.y < edge ? page(uTo, q, i) : page(uFrom, q, i);
  if (now.x > 0.0 && now.x < 1.0) {
    float d = edge - id.y;
    if (d >= 0.0 && d < 1.0) g = vec2(${code('=')}, 2.6);
    else if (d >= 1.0 && d < 5.0) g = vec2(floor(1.0 + hash(id + uTick * 7.0) * 14.0), 1.9 - d * 0.2);
  }
  if (mod(id.x, uWide) >= uWide - 1.0) g = vec2(0.0);
  float along = p.y / uRes.y;
  vec3 hot = along < 0.55 ? mix(uHot[0], uHot[1], along / 0.55) : mix(uHot[1], uHot[2], (along - 0.55) / 0.45);
  float room = 1.0 - step(0.3, texture(uMask, (id + 0.5) / vec2(textureSize(uMask, 0))).r);
  float ink = min(1.0, g.y * mix(uStrength * (1.0 + 0.8 * now.z), 1.0, now.y));
  float a = glyph(g.x, fract(p / uCell)) * ink * room;
  float ground = mod(id.x, uWide) >= uWide - 1.0 ? 0.0 : uFill * now.y * room;
  a += ground * (1.0 - a);
  colour = vec4(mix(uInk, hot, now.y) * a, a);
}`

/** '#6CE880' or 'rgb(108, 232, 128)' as three numbers from 0 to 1. */
export function rgb(value) {
  const hex = /^#([0-9a-f]{6})$/i.exec(value.trim())
  if (hex) return [0, 2, 4].map((i) => parseInt(hex[1].slice(i, i + 2), 16) / 255)
  return (value.match(/[\d.]+/g) || [0, 0, 0]).slice(0, 3).map((n) => Number(n) / 255)
}

/** Returns null where WebGL2 is missing: the page then simply has no pattern. */
export function createField(canvas, { font }) {
  const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false, powerPreference: 'low-power' })
  if (!gl) return null
  const program = gl.createProgram()
  for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FIELD]]) {
    const shader = gl.createShader(type)
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(gl.getShaderInfoLog(shader))
    gl.attachShader(program, shader)
  }
  gl.linkProgram(program)
  gl.useProgram(program)
  gl.bindVertexArray(gl.createVertexArray())
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
  for (const unit of [0, 1]) {
    gl.activeTexture(gl.TEXTURE0 + unit)
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture())
    const filter = unit ? gl.NEAREST : gl.LINEAR
    for (const [key, value] of [[gl.TEXTURE_MIN_FILTER, filter], [gl.TEXTURE_MAG_FILTER, filter], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, key, value)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 1, 1, 0, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array([0]))
  }
  const at = new Map()
  const uniform = (name) => {
    if (!at.has(name)) at.set(name, gl.getUniformLocation(program, name))
    return at.get(name)
  }
  const upload = (unit, image) => {
    gl.activeTexture(gl.TEXTURE0 + unit)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, gl.RED, gl.UNSIGNED_BYTE, image)
  }
  let glyphs = ''
  const drawGlyphs = (w, h) => {
    const sheet = document.createElement('canvas')
    sheet.width = w * N
    sheet.height = h
    const ctx = sheet.getContext('2d')
    ctx.fillStyle = '#fff'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.font = `500 ${w / 0.6}px ${font}`
    for (let i = 0; i < N; i += 1) ctx.fillText(GLYPHS[i], (i + 0.5) * w, h * 0.54)
    upload(0, sheet)
    glyphs = `${w}x${h}`
  }
  const cell = (view) => view.cell.map((v) => Math.max(3, Math.round(v * view.dpr)))

  return {
    /** Size of the mask, one pixel per character, and mask pixels per CSS pixel. */
    maskSize(view) {
      const [w, h] = cell(view)
      return { width: Math.ceil(canvas.width / w), height: Math.ceil(canvas.height / h), x: view.dpr / w, y: view.dpr / h }
    },
    setMask(image) { upload(1, image) },
    resetGlyphs() { glyphs = '' },
    render(view) {
      const [w, h] = cell(view)
      if (glyphs !== `${w}x${h}`) drawGlyphs(w, h)
      gl.viewport(0, 0, canvas.width, canvas.height)
      gl.uniform1i(uniform('uGlyphs'), 0)
      gl.uniform1i(uniform('uMask'), 1)
      gl.uniform2f(uniform('uRes'), canvas.width, canvas.height)
      gl.uniform2f(uniform('uCell'), w, h)
      gl.uniform2f(uniform('uCentre'), ...view.centre)
      gl.uniform1f(uniform('uUnit'), view.unit * view.dpr)
      gl.uniform1f(uniform('uWide'), view.wide)
      gl.uniform1i(uniform('uFrom'), view.from)
      gl.uniform1i(uniform('uTo'), view.to)
      gl.uniform4fv(uniform('uSlice'), view.slices)
      gl.uniform1f(uniform('uTick'), view.tick)
      gl.uniform1f(uniform('uStrength'), view.strength)
      gl.uniform1f(uniform('uFill'), view.fill)
      gl.uniform3f(uniform('uInk'), ...view.ink)
      gl.uniform3fv(uniform('uHot'), view.hot.flat())
      gl.drawArrays(gl.TRIANGLES, 0, 3)
    },
    dispose() { gl.getExtension('WEBGL_lose_context')?.loseContext() },
  }
}
