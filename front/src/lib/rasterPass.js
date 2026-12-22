import * as THREE from 'three'

// Raster pass: the sculpture is rendered once at full resolution, then read back as cells.
// The same picture appears in three states, which is also what the product does with a video:
//   dots    not looked at yet: one dot per cell, sized by the tone of the cell
//   glyphs  being read: cells around a viewfinder turn into characters of matching density
//   frame   found: inside a viewfinder the untouched render shows through, sharp
// A scan head crosses the field now and then and leaves a short lime-to-mint trail.
const GLYPHS = '.:-=+*o#%@'
const MAX_FRAMES = 6 // the viewfinder and the boxes around the pointer

const vertexShader = /* glsl */ `
  void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }
`

const fragmentShader = /* glsl */ `
  uniform sampler2D tScene;
  uniform sampler2D tGlyphs;
  uniform vec2 uRes;
  uniform float uCell;
  uniform vec3 uInk;
  uniform vec3 uFrame;
  uniform vec3 uHot0;
  uniform vec3 uHot1;
  uniform vec4 uFrames[${MAX_FRAMES}];   // left, bottom, right, top in device pixels
  uniform float uHalo[${MAX_FRAMES}];    // how far reading reaches past each frame
  uniform float uMargin[${MAX_FRAMES}];  // clear paper around each frame
  uniform float uScan;
  uniform float uScanOn;
  uniform float uReveal;
  uniform float uField;     // strength of the empty field's dots
  uniform vec2 uFieldFade;  // x range over which the empty field fades in
  uniform float uSeed;
  uniform float uTear;      // cells a torn band may jump
  uniform float uGain;
  uniform float uRadius;    // corner radius of the frames, in device pixels

  const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);
  float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  vec3 toSRGB(vec3 c) { return mix(c * 12.92, 1.055 * pow(max(c, 0.0), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c)); }

  // Signed distance to a frame with round corners: negative inside.
  float frameDistance(vec2 p, vec4 f) {
    float r = min(uRadius, 0.14 * min(f.z - f.x, f.w - f.y));
    vec2 q = abs(p - 0.5 * (f.xy + f.zw)) - 0.5 * (f.zw - f.xy) + r;
    return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
  }

  // Tone of the scene around a point: light on ink prints the highlights.
  float toneAt(vec2 p, float size, out float cover) {
    vec4 s = textureLod(tScene, p / uRes, log2(size) - 0.6);
    cover = clamp(s.a, 0.0, 1.0);
    float lum = dot(toSRGB(s.rgb / max(cover, 1e-4)), LUMA);
    float tone = clamp((lum - 0.12) * uGain, 0.0, 1.0);
    return cover * mix(0.16, 1.0, tone);
  }

  void main() {
    vec2 frag = gl_FragCoord.xy;

    float clearance = 1e6;
    float edge = 1e6;
    for (int i = 0; i < ${MAX_FRAMES}; i++) {
      edge = min(edge, frameDistance(frag, uFrames[i]));
      // Square margins: whole cells drop out, so the edge of the clearing is a row of cells.
      vec2 q = abs((floor(frag / uCell) + 0.5) * uCell - 0.5 * (uFrames[i].xy + uFrames[i].zw)) - 0.5 * (uFrames[i].zw - uFrames[i].xy);
      clearance = min(clearance, max(q.x, q.y) - uMargin[i]);
    }
    if (edge < 0.5) {
      vec4 raw = texture2D(tScene, frag / uRes);
      float a = clamp(0.5 - edge, 0.0, 1.0);
      gl_FragColor = vec4(mix(uFrame, toSRGB(raw.rgb / max(raw.a, 1e-4)), raw.a) * a, a);
      return;
    }

    vec2 id = floor(frag / uCell);
    vec2 centre = (id + 0.5) * uCell;
    vec2 p = (frag - centre) / uCell; // -0.5 .. 0.5 inside the cell

    // A torn signal moves whole rows of cells, never half a cell.
    float band = floor(id.y / 4.0);
    float jump = step(hash(vec2(band, uSeed)), 0.34) * floor((hash(vec2(band, uSeed + 3.0)) - 0.5) * 2.0 * uTear);
    vec2 shift = vec2(jump * uCell, 0.0);

    float cover;
    float tone = toneAt(centre + shift, uCell, cover);

    // Scan head: every cell behind it is either lit or not, and fewer stay lit further back.
    float behind = (uScan - centre.x) / uCell;
    float tail = uScanOn * step(0.0, behind) * exp(-behind / 9.0);
    float lit = step(hash(id + 9.0), tail * 1.25);
    vec3 hot = mix(uHot0, uHot1, clamp(centre.y / uRes.y * 1.4 - 0.2, 0.0, 1.0));

    // dots: round while small, squaring off as they fill the cell
    float aa = 0.75 / uCell;
    float r = 0.49 * sqrt(min(1.0, tone * (1.0 + lit * 0.5)));
    float shape = mix(length(p), max(abs(p.x), abs(p.y)), smoothstep(0.32, 0.49, r));
    float mark = (1.0 - smoothstep(r - aa, r + aa, shape)) * step(0.02, tone);

    // the empty field: one faint dot every fourth cell
    float every = step(mod(id.x, 4.0), 0.5) * step(mod(id.y, 4.0), 0.5);
    float bare = every * (1.0 - smoothstep(0.13 - aa, 0.13 + aa, length(p))) * (1.0 - step(0.04, cover));
    bare *= uField * smoothstep(uFieldFade.x, uFieldFade.y, frag.x);

    // glyphs: two cells wide and tall, large enough to be read as characters
    float wide = uCell * 2.0;
    vec2 gid = floor(frag / wide);
    vec2 gc = (gid + 0.5) * wide;
    float reach = 0.0;
    for (int i = 0; i < ${MAX_FRAMES}; i++) {
      if (uHalo[i] > 0.0) reach = max(reach, 1.0 - max(0.0, frameDistance(gc, uFrames[i])) / uHalo[i]);
    }
    if (reach > 0.12 + hash(gid * 1.7) * 0.6) {
      float gCover;
      float gTone = toneAt(gc + shift, wide, gCover);
      float g = floor(min(gTone, 0.999) * ${GLYPHS.length.toFixed(1)});
      vec2 q = fract(frag / wide);
      mark = texture2D(tGlyphs, vec2((g + q.x) / ${GLYPHS.length.toFixed(1)}, q.y)).r * step(0.03, gCover);
      lit = 0.0;
      bare = 0.0;
    }

    // First appearance: the head prints the field from left to right in dithered order.
    float printed = step(centre.x / uRes.x + hash(id + 4.0) * 0.12, uReveal * 1.12);
    float alpha = max(mark, bare) * printed * step(0.0, clearance);
    gl_FragColor = vec4(mix(uInk, hot, lit) * alpha, alpha);
  }
`

function glyphAtlas(size, font) {
  const canvas = document.createElement('canvas')
  canvas.width = size * GLYPHS.length
  canvas.height = size
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#000'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.fillStyle = '#fff'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.font = `600 ${Math.round(size * 1.12)}px ${font}`
  for (let i = 0; i < GLYPHS.length; i += 1) ctx.fillText(GLYPHS[i], (i + 0.5) * size, size * 0.54)
  const texture = new THREE.CanvasTexture(canvas)
  texture.minFilter = THREE.LinearFilter
  texture.magFilter = THREE.LinearFilter
  texture.generateMipmaps = false
  return texture
}

/**
 * colors: { ink, frame, hot0, hot1 } as CSS colours.
 * render(scene, camera, view) draws one picture; everything in `view` is in CSS pixels from the
 * canvas's top-left corner: { cell, frames: [{ left, top, width, height, halo, margin }], scan, reveal, tear, seed, fade }.
 */
export function createRasterPass(renderer, { colors, font = 'monospace', samples = 4 }) {
  const target = new THREE.WebGLRenderTarget(1, 1, {
    samples,
    type: THREE.HalfFloatType,
    generateMipmaps: true,
    minFilter: THREE.LinearMipmapLinearFilter,
    magFilter: THREE.LinearFilter,
  })
  const colour = (value) => new THREE.Color().setStyle(value, THREE.LinearSRGBColorSpace) // keep display values
  const uniforms = {
    tScene: { value: target.texture },
    tGlyphs: { value: null },
    uRes: { value: new THREE.Vector2(1, 1) },
    uCell: { value: 8 },
    uInk: { value: colour(colors.ink) },
    uFrame: { value: colour(colors.frame) },
    uHot0: { value: colour(colors.hot0) },
    uHot1: { value: colour(colors.hot1) },
    uFrames: { value: Array.from({ length: MAX_FRAMES }, () => new THREE.Vector4()) },
    uHalo: { value: new Array(MAX_FRAMES).fill(0) },
    uMargin: { value: new Array(MAX_FRAMES).fill(0) },
    uScan: { value: 0 },
    uScanOn: { value: 0 },
    uReveal: { value: 1 },
    uField: { value: 0.22 },
    uFieldFade: { value: new THREE.Vector2(0, 1) },
    uSeed: { value: 0 },
    uTear: { value: 0 },
    uGain: { value: 1.15 },
    uRadius: { value: 0 },
  }
  const material = new THREE.ShaderMaterial({
    vertexShader,
    fragmentShader,
    uniforms,
    depthTest: false,
    depthWrite: false,
    blending: THREE.NoBlending, // the output is already premultiplied
  })
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material)
  quad.frustumCulled = false
  const quadScene = new THREE.Scene()
  quadScene.add(quad)
  const quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1)
  const size = new THREE.Vector2()
  let atlasSize = 0

  return {
    maxFrames: MAX_FRAMES,
    render(scene, camera, view) {
      renderer.getDrawingBufferSize(size)
      const dpr = renderer.getPixelRatio()
      const cell = Math.max(3, Math.round(view.cell * dpr))
      if (target.width !== size.x || target.height !== size.y) target.setSize(size.x, size.y)
      if (atlasSize !== cell * 2) {
        atlasSize = cell * 2
        uniforms.tGlyphs.value?.dispose()
        uniforms.tGlyphs.value = glyphAtlas(atlasSize, font)
      }
      uniforms.uRes.value.copy(size)
      uniforms.uCell.value = cell
      uniforms.uRadius.value = 12 * dpr
      for (let i = 0; i < MAX_FRAMES; i += 1) {
        const f = view.frames?.[i]
        if (f) uniforms.uFrames.value[i].set(f.left * dpr, size.y - (f.top + f.height) * dpr, (f.left + f.width) * dpr, size.y - f.top * dpr)
        else uniforms.uFrames.value[i].set(-1e5, -1e5, -1e5, -1e5)
        uniforms.uHalo.value[i] = f ? f.halo * dpr : 0
        uniforms.uMargin.value[i] = f ? f.margin * dpr : 0
      }
      uniforms.uScanOn.value = view.scan == null ? 0 : 1
      uniforms.uScan.value = (view.scan ?? 0) * dpr
      uniforms.uReveal.value = view.reveal ?? 1
      uniforms.uSeed.value = view.seed ?? 0
      uniforms.uTear.value = view.tear ?? 0
      uniforms.uFieldFade.value.set((view.fade?.[0] ?? 0) * dpr, (view.fade?.[1] ?? 1) * dpr)
      renderer.setRenderTarget(target)
      renderer.clear()
      renderer.render(scene, camera)
      renderer.setRenderTarget(null)
      renderer.render(quadScene, quadCamera)
    },
    dispose() {
      target.dispose()
      uniforms.tGlyphs.value?.dispose()
      material.dispose()
      quad.geometry.dispose()
    },
  }
}
