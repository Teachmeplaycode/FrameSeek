// The living ASCII ground of the homepage: full-page kinetic characters, drawn with WebGL2. Flat, crisp,
// continuously alive across 8 distinct animated scenes (waves, twin koi, optical aperture, topographic
// silk, binary dipole flow, origami wings, film timeline, Truchet pulse lattice). lib/backdrop.js drives
// time, scene morphs, smooth scan ribbon, and pointer lens; lib/pace.js how often and how finely.
//
// What it costs: a scene is worked out for each character (some 12,000 on a laptop), in the vertex
// shader, and a character that stays blank draws nothing. Worked out for each pixel, as it once was, the
// koi alone kept a laptop's graphics chip busy and the whole page stuttered. Each scene is a program of
// its own, compiled before its turn and never waited for, so opening the page is not held up either.
const GLYPHS = " .:-=+*#%@/\\|_01oOx<>[]^~'"
const N = GLYPHS.length
const code = (ch) => {
  const idx = GLYPHS.indexOf(ch)
  if (idx < 0) throw new Error(`Unknown ASCII glyph: ${ch}`)
  return `${idx}.0`
}

export const SCENES = [
  { id: 'wave', label: '波纹' },
  { id: 'koi', label: '游鱼' },
  { id: 'lens', label: '镜头' },
  { id: 'ridge', label: '折浪' },
  { id: 'dipole', label: '双星' },
  { id: 'wings', label: '振翼' },
  { id: 'film', label: '帧流' },
  { id: 'lattice', label: '矩阵' },
]
export const PAGES = SCENES.length

const HEAD = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D uMask;        // where words, icons, and solid cards stand
uniform int uColumns;           // characters in a row
uniform vec2 uRes;              // device pixels
uniform vec2 uCell;             // device pixels per character
uniform vec2 uCentre;           // 0..1 focal centre
uniform float uUnit;            // device pixels per logical unit
uniform int uPart;              // 0: this scene alone; 1: the one that leaves; 2: the one that comes
uniform float uMorph;           // 0..1 transition wave progress
uniform vec2 uOrigin;           // 0..1 transition wave origin
uniform float uTime;            // continuous seconds (never sped up by pointer)
uniform float uScan;            // 0..1 smooth ambient scan position
uniform vec3 uHand;             // xy: 0..1 pointer, z: 0..1 lens presence
uniform float uStrength;        // base ink opacity
uniform vec3 uInk;
uniform vec3 uHot[3];
out vec2 vAt;                   // place on the sheet of characters
flat out vec4 vInk;             // colour of the whole character, premultiplied

const float PI = 3.14159265;
const float TAU = 6.28318530;

float hash(vec2 p) {
  uvec2 q = uvec2(ivec2(p) + 4096) * uvec2(1597334673u, 3812015801u);
  uint n = (q.x ^ q.y) * 1597334673u;
  return (float(n >> 8) + 0.5) / 16777216.0;
}

float angleGlyph(float a) {
  float s = fract(a / PI + 0.125);
  if (s < 0.25) return ${code('-')};
  if (s < 0.50) return ${code('/')};
  if (s < 0.75) return ${code('|')};
  return ${code('\\')};
}

float sdSegment(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a, ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-5), 0.0, 1.0);
  return length(pa - ba * h);
}
`

// Each scene returns vec3(glyphIndex, strength, accent).
const BODIES = [
`vec3 sceneWave(vec2 q, vec2 id, float t) {
  vec2 c1 = vec2(0.56 * cos(t * 0.52), 0.36 * sin(t * 0.68));
  vec2 c2 = vec2(-0.64 * cos(t * 0.41 + 1.3), 0.42 * cos(t * 0.57));
  vec2 c3 = vec2(0.18 * sin(t * 0.33), -0.52 * cos(t * 0.45));
  float d1 = length(q - c1);
  float d2 = length(q - c2);
  float d3 = length(q - c3);
  float w = 0.45 * sin(d1 * 8.2 - t * 2.4)
          + 0.38 * sin(d2 * 7.0 - t * 2.0)
          + 0.17 * cos(d3 * 9.6 - t * 1.6);
  float contour = abs(w);
  if (w > 0.62) {
    float g = w > 0.80 ? ${code('+')} : ${code('*')};
    return vec3(g, 1.15, smoothstep(0.62, 0.90, w) * 0.85);
  }
  if (contour < 0.11) {
    vec2 grad = normalize((q - c1) / (d1 + 0.15) * cos(d1 * 8.2 - t * 2.4)
                        + (q - c2) / (d2 + 0.15) * cos(d2 * 7.0 - t * 2.0) + 1e-4);
    float ang = atan(grad.y, grad.x) + PI * 0.5;
    return vec3(angleGlyph(ang), 1.0, 0.18);
  }
  if (w < -0.56) {
    return vec3(mod(id.x + id.y, 2.0) < 1.0 ? ${code('~')} : ${code('-')}, 0.85, 0.0);
  }
  if (mod(id.x, 3.0) < 1.0 && mod(id.y, 2.0) < 1.0) {
    return vec3(w > 0.15 ? ${code(':')} : ${code('.')}, 0.55 + 0.25 * w, 0.0);
  }
  return vec3(0.0);
}
#define SCENE sceneWave`,
`vec2 koiPos(float s, float phase) {
  float a = s * 0.44 + phase;
  return vec2(1.16 * sin(a) + 0.16 * cos(a * 2.0), 0.44 * sin(a * 2.0) + 0.02);
}

vec3 sceneKoi(vec2 q, vec2 id, float t) {
  float bestBody = 9.0;
  float bestSpine = 0.0;
  float bestFin = 9.0;
  float bestDir = 0.0;

  // Two swimming koi ribbons gliding along phase-shifted figure-8 currents.
  for (int f = 0; f < 2; f++) {
    float phase = float(f) * 3.14159 + 0.4;
    float scale = f == 0 ? 1.0 : 0.72;
    float speed = f == 0 ? 1.0 : 0.88;
    float tf = t * speed;
    vec2 prev = koiPos(tf, phase);
    for (int j = 1; j <= 12; j++) {
      float fj = float(j) / 12.0;
      vec2 cur = koiPos(tf - float(j) * 0.21, phase);
      vec2 seg = prev - cur;
      float segLen = max(length(seg), 1e-4);
      vec2 dir = seg / segLen;
      vec2 perp = vec2(-dir.y, dir.x);
      float sway = sin(t * 4.4 - float(j) * 0.62 + phase) * 0.042 * fj * scale;
      vec2 pA = prev + perp * sway * 0.6;
      vec2 pB = cur + perp * sway;

      // Sleek elongated koi silhouette: fuller shoulders tapering into a flowing ribbon tail.
      float r = scale * (0.105 * sin(pow(fj, 0.46) * PI) + 0.014 * (1.0 - fj));
      float d = sdSegment(q, pA, pB) - r;
      if (d < bestBody) {
        bestBody = d;
        bestSpine = 1.0 - fj;
        bestDir = atan(dir.y, dir.x);
      }

      // Sweeping pectoral fins around segment 2-3 and forked caudal tail at segment 12.
      if (j == 2 || j == 3) {
        float finSweep = 0.28 * scale * (0.86 + 0.18 * sin(t * 3.0 + phase));
        vec2 tipL = cur - dir * 0.18 * scale + perp * finSweep;
        vec2 tipR = cur - dir * 0.18 * scale - perp * finSweep;
        bestFin = min(bestFin, min(sdSegment(q, cur, tipL), sdSegment(q, cur, tipR)) - 0.032 * scale);
      }
      if (j == 12) {
        float tailSpread = 0.23 * scale;
        vec2 forkL = pB - dir * 0.26 * scale + perp * (tailSpread + sway * 1.8);
        vec2 forkR = pB - dir * 0.26 * scale - perp * (tailSpread - sway * 1.8);
        bestFin = min(bestFin, min(sdSegment(q, pB, forkL), sdSegment(q, pB, forkR)) - 0.026 * scale);
      }
      prev = cur;
    }
  }

  if (bestBody < 0.0) {
    float core = smoothstep(0.0, -0.09, bestBody);
    float g = core > 0.68 ? ${code('@')} : core > 0.38 ? ${code('#')} : ${code('=')};
    if (bestSpine > 0.82 && core > 0.45) g = ${code('O')};
    float accent = smoothstep(0.35, 0.95, bestSpine) * 0.85 + core * 0.25;
    return vec3(g, 1.15, clamp(accent, 0.0, 1.0));
  }
  if (bestFin < 0.0) {
    return vec3(angleGlyph(bestDir + 0.55), 0.95, 0.55);
  }

  // Expanding water wake rings trailing behind the swimming koi.
  float wake = 0.0;
  for (int w = 0; w < 3; w++) {
    float age = fract(t * 0.34 + float(w) * 0.333);
    vec2 center = koiPos(t - age * 2.2, float(w) * 3.14159 + 0.4);
    float rad = 0.16 + age * 0.95;
    float ring = exp(-pow((length(q - center) - rad) * 14.0, 2.0)) * (1.0 - age);
    wake = max(wake, ring);
  }
  if (wake > 0.24) {
    return vec3(wake > 0.56 ? ${code('~')} : ${code(':')}, 0.72 + wake * 0.45, wake * 0.65);
  }

  // Calm drifting current dots.
  float drift = sin(q.x * 3.2 - t * 0.9 + sin(q.y * 2.6 + t * 0.5));
  if (mod(id.x, 3.0) < 1.0 && mod(id.y, 2.0) < 1.0) {
    return vec3(drift > 0.45 ? ${code('-')} : ${code('.')}, 0.48 + 0.18 * drift, 0.0);
  }
  return vec3(0.0);
}
#define SCENE sceneKoi`,
`vec3 sceneLens(vec2 q, vec2 id, float t) {
  float r = length(q);
  float a = atan(q.y, q.x);
  float breath = 0.06 * sin(t * 1.15);

  // Rotating radar sweep beam.
  float sweep = fract((a - t * 0.85) / TAU);
  float beam = smoothstep(0.24, 0.0, sweep) * smoothstep(1.65, 0.2, r);

  // Outer rotating compass ring + degree ticks.
  float outerR = 1.16 + breath * 0.5;
  if (abs(r - outerR) < 0.026) {
    float tick = fract((a + t * 0.22) * 12.0 / TAU);
    float g = tick < 0.16 ? ${code('+')} : angleGlyph(a + PI * 0.5);
    return vec3(g, 1.05, tick < 0.16 ? 0.75 : beam * 0.8);
  }

  // 6 kinetic rotating iris blades.
  float rIn = 0.46 + breath;
  float rOut = 0.94 + breath * 0.7;
  if (r > rIn && r < rOut) {
    float bladeAngle = a - t * 0.36 + (r - rIn) * 1.35;
    float sector = fract(bladeAngle * 6.0 / TAU);
    if (sector < 0.07 || abs(r - rIn) < 0.024 || abs(r - rOut) < 0.024) {
      return vec3(${code('+')}, 1.1, 0.72);
    }
    if (sector < 0.44) {
      return vec3(angleGlyph(a + 0.65), 0.9, beam * 0.9);
    }
    return vec3(mod(id.x + id.y, 2.0) < 1.0 ? ${code(':')} : ${code('.')}, 0.55, beam * 0.5);
  }

  // Inner viewfinder brackets and pulsing core.
  if (r < 0.14 + 0.02 * sin(t * 2.4)) {
    return vec3(r < 0.06 ? ${code('+')} : ${code('o')}, 1.15, 0.85);
  }
  vec2 aq = abs(q);
  if (abs(aq.x - 0.30) < 0.025 && aq.y < 0.14) {
    return vec3(q.x < 0.0 ? ${code('[')} : ${code(']')}, 1.05, 0.6);
  }
  if (abs(aq.y - 0.30) < 0.022 && aq.x < 0.08) {
    return vec3(${code('-')}, 0.9, 0.4);
  }

  // Outer telemetry grid with traveling coordinate pulses.
  if (mod(id.x, 7.0) < 1.0 && mod(id.y, 4.0) < 1.0) {
    float pulse = smoothstep(0.65, 0.98, sin(r * 3.8 - t * 2.0));
    return vec3(pulse > 0.3 ? ${code('+')} : ${code('.')}, 0.62 + 0.45 * pulse, pulse * 0.8);
  }
  if (beam > 0.18 && mod(id.x + id.y, 2.0) < 1.0) {
    return vec3(${code(':')}, 0.75 * beam + 0.3, beam * 0.85);
  }
  return vec3(0.0);
}
#define SCENE sceneLens`,
`vec3 sceneRidge(vec2 q, vec2 id, float t) {
  float bestCrest = 9.0;
  float bestSlope = 0.0;
  float bestGlow = 0.0;
  float shade = 0.0;

  for (int m = 0; m < 8; m++) {
    float fm = float(m);
    float baseY = -0.92 + fm * 0.27;
    float p1 = q.x * (1.8 + 0.18 * fm) + t * (0.62 + 0.07 * fm) + fm * 1.1;
    float p2 = q.x * (3.6 - 0.15 * fm) - t * (0.95 - 0.05 * fm) + fm * 2.3;
    float y = baseY + 0.15 * sin(p1) + 0.065 * cos(p2) + 0.03 * sin(q.x * 5.8 + t * 1.4);
    float slope = 0.15 * (1.8 + 0.18 * fm) * cos(p1) - 0.065 * (3.6 - 0.15 * fm) * sin(p2);
    float dy = q.y - y;

    if (abs(dy) < bestCrest) {
      bestCrest = abs(dy);
      bestSlope = slope;
      bestGlow = smoothstep(0.55, 0.98, sin(q.x * 2.4 - t * 1.9 + fm * 0.9));
    }
    if (dy > 0.03 && dy < 0.16) {
      shade = max(shade, 1.0 - (dy - 0.03) / 0.13);
    }
  }

  if (bestCrest < 0.034) {
    float g = bestGlow > 0.55 ? ${code('=')} : angleGlyph(atan(bestSlope, 1.0));
    return vec3(g, 1.12, bestGlow * 0.88);
  }
  if (shade > 0.15) {
    float g = shade > 0.62 ? ${code(':')} : ${code('.')};
    if (mod(id.x + id.y, 2.0) < 1.0) return vec3(g, 0.45 + 0.45 * shade, 0.0);
  }
  if (mod(id.x, 8.0) < 1.0 && mod(id.y, 4.0) < 1.0) {
    return vec3(${code('.')}, 0.45, 0.0);
  }
  return vec3(0.0);
}
#define SCENE sceneRidge`,
`vec3 sceneDipole(vec2 q, vec2 id, float t) {
  vec2 p1 = vec2(0.72 * cos(t * 0.58), 0.46 * sin(t * 0.58));
  vec2 p2 = -p1;
  vec2 d1 = q - p1;
  vec2 d2 = q - p2;
  float r1 = length(d1);
  float r2 = length(d2);

  // Orbiting binary cores.
  if (r1 < 0.13 || r2 < 0.13) {
    float rc = min(r1, r2);
    return vec3(rc < 0.06 ? ${code('@')} : ${code('O')}, 1.2, 0.92);
  }

  vec2 E = d1 / (r1 * r1 + 0.05) - d2 / (r2 * r2 + 0.05);
  float mag = length(E);
  float ang = atan(E.y, E.x);

  // Streamline phase & traveling energy pulses between the two poles.
  float flux = atan(d1.y, d1.x) - atan(d2.y, d2.x);
  float potential = log((r1 + 0.04) / (r2 + 0.04));
  float line = abs(sin(flux * 6.0));
  float pulse = smoothstep(0.55, 0.98, sin(potential * 4.5 - t * 3.1));

  if (line < 0.22) {
    float g = pulse > 0.45 ? ${code('+')} : angleGlyph(ang);
    return vec3(g, 0.82 + 0.35 * pulse, pulse * 0.85);
  }
  if (mod(id.x, 2.0) < 1.0 && mod(id.y, 2.0) < 1.0) {
    float g = mag > 1.8 ? angleGlyph(ang) : ${code('.')};
    return vec3(g, clamp(0.42 + mag * 0.18, 0.42, 0.95), pulse * smoothstep(0.8, 2.6, mag) * 0.5);
  }
  return vec3(0.0);
}
#define SCENE sceneDipole`,
`vec3 sceneWings(vec2 q, vec2 id, float t) {
  // Buoyant drifting geometric origami bird / kinetic moth.
  vec2 drift = vec2(0.26 * sin(t * 0.48), 0.16 * cos(t * 0.78) - 0.04);
  vec2 p = q - drift;
  float bank = 0.16 * cos(t * 0.48);
  float cb = cos(bank), sb = sin(bank);
  p = mat2(cb, -sb, sb, cb) * p;

  float flap = 0.72 + 0.28 * sin(t * 2.1);
  float lift = -0.22 * sin(t * 2.1);
  vec2 s = vec2(abs(p.x), p.y);

  // Upper wing polygon & lower wing polygon (symmetric around s.x = 0).
  vec2 root = vec2(0.04, 0.0);
  vec2 tipU = vec2(1.28 * flap, -0.42 + lift);
  vec2 midU = vec2(0.68 * flap, 0.18 + lift * 0.32);
  vec2 tipL = vec2(0.76 * flap, 0.52 + lift * 0.18);

  // Barycentric-style signed edges for crisp faceted wings.
  float eLead = sdSegment(s, root, tipU);
  float eTrail = sdSegment(s, tipU, midU);
  float eLow = sdSegment(s, midU, tipL);
  float eInner = sdSegment(s, tipL, vec2(0.04, 0.24));
  float spine = sdSegment(p, vec2(0.0, -0.34), vec2(0.0, 0.42));

  // Inside upper triangular facet.
  vec2 v0 = tipU - root, v1 = midU - root, v2 = s - root;
  float den = v0.x * v1.y - v1.x * v0.y;
  float u1 = (v2.x * v1.y - v1.x * v2.y) / (den + 1e-5);
  float v1c = (v0.x * v2.y - v2.x * v0.y) / (den + 1e-5);
  bool inUpper = u1 >= 0.0 && v1c >= 0.0 && (u1 + v1c) <= 1.0;

  // Inside lower triangular facet.
  vec2 w0 = midU - vec2(0.04, 0.24), w1 = tipL - vec2(0.04, 0.24), w2 = s - vec2(0.04, 0.24);
  float den2 = w0.x * w1.y - w1.x * w0.y;
  float u2 = (w2.x * w1.y - w1.x * w2.y) / (den2 + 1e-5);
  float v2c = (w0.x * w2.y - w2.x * w0.y) / (den2 + 1e-5);
  bool inLower = u2 >= 0.0 && v2c >= 0.0 && (u2 + v2c) <= 1.0;

  if (spine < 0.042) {
    return vec3(${code('|')}, 1.2, 0.85);
  }
  if (eLead < 0.038) {
    return vec3(p.x < 0.0 ? ${code('\\')} : ${code('/')}, 1.2, 0.92);
  }
  if (min(min(eTrail, eLow), eInner) < 0.032) {
    return vec3(${code('+')}, 1.05, 0.55);
  }
  if (inUpper) {
    float rib = fract((u1 * 5.0 + v1c * 2.0) - t * 0.6);
    float g = rib < 0.25 ? (p.x < 0.0 ? ${code('<')} : ${code('>')}) : ${code('=')};
    return vec3(g, 0.92, rib < 0.25 ? 0.55 : 0.12);
  }
  if (inLower) {
    float g = mod(id.x + id.y, 2.0) < 1.0 ? (p.x < 0.0 ? ${code('/')} : ${code('\\')}) : ${code(':')};
    return vec3(g, 0.78, 0.18);
  }

  // Shed kinetic vortex rings & drifting sparks.
  float r = length(p);
  float echo = exp(-pow(fract(r * 1.15 - t * 0.38) - 0.5, 2.0) * 90.0) * smoothstep(2.2, 0.4, r);
  if (echo > 0.28) {
    return vec3(echo > 0.6 ? ${code('+')} : ${code(':')}, 0.7 + 0.35 * echo, echo * 0.7);
  }
  vec2 windCell = floor(id + vec2(t * 2.2, -t * 0.9));
  if (hash(windCell) > 0.968) {
    return vec3(${code('*')}, 0.85, 0.6);
  }
  if (mod(id.x, 4.0) < 1.0 && mod(id.y, 3.0) < 1.0) {
    return vec3(${code('.')}, 0.42, 0.0);
  }
  return vec3(0.0);
}
#define SCENE sceneWings`,
`vec3 sceneFilm(vec2 q, vec2 id, float t) {
  // Multi-track kinetic NLE / FrameSeek timeline bands scrolling at parallax speeds.
  float trackH = 7.0;
  float track = floor(id.y / trackH);
  float row = mod(id.y, trackH);
  float dir = mod(track, 2.0) < 1.0 ? 1.0 : -1.0;
  float speed = (4.2 + mod(track * 2.3, 4.8)) * dir;
  float sx = id.x + floor(t * speed);

  // Track rails & sprocket notches.
  if (row < 1.0) {
    float isTick = mod(sx, 12.0) < 1.0 ? 1.0 : 0.0;
    return vec3(isTick > 0.5 ? ${code('+')} : ${code('-')}, isTick > 0.5 ? 0.95 : 0.45, isTick * 0.45);
  }
  if (row >= trackH - 1.0) return vec3(0.0);

  float frameW = 14.0 + mod(track * 4.0, 8.0);
  float fx = mod(sx, frameW);
  float frameId = floor(sx / frameW);
  float h = hash(vec2(frameId, track));

  // Frame borders.
  if (fx < 1.0) {
    return vec3(${code('|')}, 0.72, 0.0);
  }

  // Alternating track content: waveforms vs keyframe strips.
  if (mod(track, 2.0) < 1.0) {
    float amp = 0.5 + 0.48 * sin(sx * 0.28 + track * 1.7 + sin(sx * 0.09) * 2.0);
    float mid = (trackH - 1.0) * 0.5;
    float dist = abs(row - mid) / (mid - 0.5);
    if (dist < amp) {
      bool peak = amp > 0.84 && dist < 0.42;
      return vec3(peak ? ${code('#')} : ${code('=')}, peak ? 1.1 : 0.78, peak ? 0.85 : 0.12);
    }
    return vec3(mod(sx, 2.0) < 1.0 ? ${code('.')} : 0.0, 0.36, 0.0);
  } else {
    bool isKey = h > 0.72 && abs(fx - frameW * 0.5) < 1.5 && abs(row - 3.0) < 1.0;
    if (isKey) {
      return vec3(h > 0.86 ? ${code('*')} : ${code('+')}, 1.18, 0.92);
    }
    if (row == 3.0 && h > 0.35 && fx > 2.0 && fx < frameW - 2.0) {
      float codeBit = hash(vec2(floor(sx * 0.5), track + 19.0));
      return vec3(codeBit > 0.5 ? ${code('1')} : ${code('0')}, 0.66, 0.0);
    }
    if (mod(fx, 3.0) < 1.0 && mod(row, 2.0) < 1.0) {
      return vec3(${code(':')}, 0.42, 0.0);
    }
  }
  return vec3(0.0);
}
#define SCENE sceneFilm`,
`vec3 sceneLattice(vec2 q, vec2 id, float t) {
  // Living Truchet labyrinth with traveling signal pulses along connected arcs.
  vec2 g = q / 0.48 + vec2(t * 0.14, -t * 0.09);
  vec2 cell = floor(g);
  vec2 f = fract(g) - 0.5;
  float flipWave = sin((cell.x + cell.y) * 0.55 - t * 0.9);
  bool flip = hash(cell) + 0.18 * flipWave > 0.5;
  if (flip) f.x = -f.x;

  vec2 cA = f - vec2(0.5);
  vec2 cB = f + vec2(0.5);
  float dA = abs(length(cA) - 0.5);
  float dB = abs(length(cB) - 0.5);
  bool useA = dA < dB;
  float d = useA ? dA : dB;
  vec2 cv = useA ? cA : cB;
  float ang = atan(cv.y, cv.x) + PI * 0.5;
  if (flip) ang = PI - ang;

  float pulse = smoothstep(0.58, 0.98, sin((cell.x - cell.y) * 1.1 + atan(cv.y, cv.x) * 2.0 - t * 2.8));

  if (d < 0.085) {
    float gch = pulse > 0.55 ? ${code('+')} : angleGlyph(ang);
    return vec3(gch, 0.88 + 0.32 * pulse, pulse * 0.88);
  }
  if (length(f) < 0.09) {
    return vec3(${code('o')}, 0.65, 0.2 * pulse);
  }
  if (mod(id.x, 3.0) < 1.0 && mod(id.y, 2.0) < 1.0) {
    return vec3(${code('.')}, 0.42, 0.0);
  }
  return vec3(0.0);
}
#define SCENE sceneLattice`,
]

const MAIN = `
void main() {
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0); // off the page, until there is something to draw
  vAt = vec2(0.0);
  vInk = vec4(0.0);
  int cell = gl_VertexID >> 2; // four corners each
  vec2 id = vec2(float(cell % uColumns), float(cell / uColumns));
  // Words, icons, terminal box and solid panels stand free so legibility stays crisp.
  if (texelFetch(uMask, min(ivec2(id), textureSize(uMask, 0) - 1), 0).r >= 0.3) return;
  vec2 uv = ((id + 0.5) * uCell) / uRes;
  vec2 q = ((id + 0.5) * uCell - uCentre * uRes) / uUnit;

  // Radial/diagonal decode wavefront for smooth scene morphing.
  float aspect = uRes.x / max(uRes.y, 1.0);
  float band = 1.0;
  if (uPart != 0) {
    float dist = length((uv - uOrigin) * vec2(aspect, 1.0));
    float maxDist = length(vec2(aspect, 1.0)) + 0.15;
    band = uMorph * (maxDist + 0.32) - 0.14 - dist;
    if (uPart == 1 ? band >= 0.0 : band < 0.0) return;
  }

  vec3 res;
  float decodeGlow = 0.0;
  if (uPart == 2 && band < 0.14) {
    // Crisp Endfield-style decode shimmer along the moving wavefront.
    float kTick = floor(uTime * 18.0);
    float rnd = hash(id + kTick * 13.0);
    float edgeChar = band < 0.045 ? ${code('+')} : floor(1.0 + rnd * 15.0);
    decodeGlow = 1.0 - band / 0.14;
    res = vec3(edgeChar, 1.25, 0.95 * decodeGlow);
  } else {
    res = SCENE(q, id, uTime);
  }

  // Soft continuous ambient scan ribbon gliding across the viewport.
  float scanDist = abs(uv.x - uScan);
  float scanRibbon = exp(-pow(scanDist / 0.068, 2.0));

  // Calm optical inspection lens around the pointer (never speeds up animation).
  float lens = 0.0;
  if (uHand.z > 0.005) {
    vec2 hd = (uv - uHand.xy) * vec2(aspect, 1.0);
    float hdist = length(hd);
    lens = smoothstep(0.24, 0.02, hdist) * uHand.z;
    // Tiny subtle crosshair right at the pointer centre.
    if (hdist < 0.018 && res.x < 0.5) {
      res = vec3(${code('+')}, 0.9, 0.9 * uHand.z);
    }
  }
  if (res.x < 0.5) return; // a blank

  // PPT lime-to-mint vertical gradient.
  float along = uv.y;
  vec3 hot = along < 0.55
    ? mix(uHot[0], uHot[1], along / 0.55)
    : mix(uHot[1], uHot[2], (along - 0.55) / 0.45);

  float hotMix = clamp(res.z * 0.92 + scanRibbon * 0.62 + lens * 0.86 + decodeGlow * 0.94, 0.0, 1.0);
  float lift = 1.0 + scanRibbon * 0.62 + lens * 0.78 + decodeGlow * 0.72;
  float ink = min(0.86, res.y * uStrength * lift * mix(1.0, 2.05, res.z));
  vInk = vec4(mix(uInk, hot, hotMix), 1.0) * ink;

  vec2 corner = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));
  vec2 at = (id + corner) * uCell / uRes * 2.0 - 1.0;
  gl_Position = vec4(at.x, -at.y, 0.0, 1.0);
  vAt = vec2((clamp(res.x, 0.0, ${N - 1}.0) + corner.x) / ${N}.0, corner.y);
}`

const PIXEL = `#version 300 es
precision mediump float;
uniform sampler2D uGlyphs;
in vec2 vAt;
flat in vec4 vInk;
out vec4 colour;
void main() { colour = vInk * texture(uGlyphs, vAt).r; }`


/** '#6CE880' or 'rgb(108, 232, 128)' as three numbers from 0 to 1. */
export function rgb(value) {
  const hex = /^#([0-9a-f]{6})$/i.exec(value.trim())
  if (hex) return [0, 2, 4].map((i) => parseInt(hex[1].slice(i, i + 2), 16) / 255)
  return (value.match(/[\d.]+/g) || [0, 0, 0]).slice(0, 3).map((n) => Number(n) / 255)
}

/** Returns null where WebGL2 is missing: the page then simply has no pattern. */
export function createField(canvas, { font }) {
  const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false, powerPreference: 'low-power' })
  if (!gl || gl.isContextLost()) return null
  // Lets a program be compiled beside the page; without it the first use of a scene waits for it.
  const parallel = gl.getExtension('KHR_parallel_shader_compile')
  const shader = (type, source) => {
    const made = gl.createShader(type)
    gl.shaderSource(made, source)
    gl.compileShader(made)
    return made
  }
  const pixel = shader(gl.FRAGMENT_SHADER, PIXEL)
  const programs = new Array(PAGES).fill(null) // { program, vertex, at: uniform locations once it is ready }
  const prepare = (page) => {
    if (programs[page]) return programs[page]
    const program = gl.createProgram()
    const vertex = shader(gl.VERTEX_SHADER, HEAD + BODIES[page] + MAIN)
    gl.attachShader(program, vertex)
    gl.attachShader(program, pixel)
    gl.linkProgram(program)
    programs[page] = { program, vertex, at: null }
    return programs[page]
  }
  const ready = (page) => {
    const entry = prepare(page)
    if (entry.at) return true
    if (parallel && !gl.getProgramParameter(entry.program, parallel.COMPLETION_STATUS_KHR)) return false
    if (!gl.getProgramParameter(entry.program, gl.LINK_STATUS)) {
      if (gl.isContextLost()) return false
      throw new Error(gl.getShaderInfoLog(entry.vertex) || gl.getShaderInfoLog(pixel) || gl.getProgramInfoLog(entry.program))
    }
    const found = new Map()
    entry.at = (name) => {
      if (!found.has(name)) found.set(name, gl.getUniformLocation(entry.program, name))
      return found.get(name)
    }
    return true
  }
  // Two triangles for each character, all in one draw: no attributes, the vertex number says it all.
  const vao = gl.createVertexArray()
  const corners = gl.createBuffer()
  gl.bindVertexArray(vao)
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, corners)
  let cells = 0
  const reserve = (count) => {
    if (count <= cells) return
    const list = new Uint32Array(count * 6)
    for (let i = 0, v = 0; i < list.length; i += 6, v += 4) list.set([v, v + 1, v + 2, v + 2, v + 1, v + 3], i)
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, list, gl.STATIC_DRAW)
    cells = count
  }
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
  gl.clearColor(0, 0, 0, 0)
  const textures = []
  for (const unit of [0, 1]) {
    gl.activeTexture(gl.TEXTURE0 + unit)
    const tex = gl.createTexture()
    textures.push(tex)
    gl.bindTexture(gl.TEXTURE_2D, tex)
    const filter = unit ? gl.NEAREST : gl.LINEAR
    for (const [key, value] of [
      [gl.TEXTURE_MIN_FILTER, filter],
      [gl.TEXTURE_MAG_FILTER, filter],
      [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE],
      [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
    ]) gl.texParameteri(gl.TEXTURE_2D, key, value)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 1, 1, 0, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array([0]))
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
  const drawScene = (page, part, view, w, h) => {
    const { program, at } = programs[page]
    const columns = Math.ceil(canvas.width / w)
    const count = columns * Math.ceil(canvas.height / h)
    reserve(count)
    gl.useProgram(program)
    gl.uniform1i(at('uGlyphs'), 0)
    gl.uniform1i(at('uMask'), 1)
    gl.uniform1i(at('uColumns'), columns)
    gl.uniform2f(at('uRes'), canvas.width, canvas.height)
    gl.uniform2f(at('uCell'), w, h)
    gl.uniform2f(at('uCentre'), ...view.centre)
    gl.uniform1f(at('uUnit'), view.unit * view.dpr)
    gl.uniform1i(at('uPart'), part)
    gl.uniform1f(at('uMorph'), view.morph)
    gl.uniform2f(at('uOrigin'), view.origin[0], view.origin[1])
    gl.uniform1f(at('uTime'), view.time)
    gl.uniform1f(at('uScan'), view.scan)
    gl.uniform3f(at('uHand'), view.hand[0], view.hand[1], view.handAlpha)
    gl.uniform1f(at('uStrength'), view.strength)
    gl.uniform3f(at('uInk'), ...view.ink)
    gl.uniform3fv(at('uHot'), view.hot.flat())
    gl.drawElements(gl.TRIANGLES, count * 6, gl.UNSIGNED_INT, 0)
  }

  return {
    /** Starts compiling a scene, to have it ready when its turn comes. */
    prepare,
    /** Whether a scene can be drawn without waiting. */
    ready,
    /** Size of the mask, one pixel per character, and mask pixels per CSS pixel. */
    maskSize(view) {
      const [w, h] = cell(view)
      return { width: Math.ceil(canvas.width / w), height: Math.ceil(canvas.height / h), x: view.dpr / w, y: view.dpr / h }
    },
    setMask(image) { upload(1, image) },
    resetGlyphs() { glyphs = '' },
    /** Draws one frame. False when a scene it needs is still being compiled: what was drawn last stays. */
    render(view) {
      if (gl.isContextLost()) return false
      // The scene that leaves and the one that comes share the page; at either end only one is left.
      const parts = view.morph <= 0.001 ? [[view.from, 0]]
        : view.morph >= 0.999 ? [[view.to, 0]] : [[view.from, 1], [view.to, 2]]
      const needed = parts.filter(([page]) => page >= 0)
      if (!needed.every(([page]) => ready(page))) return false
      const [w, h] = cell(view)
      if (glyphs !== `${w}x${h}`) drawGlyphs(w, h)
      gl.viewport(0, 0, canvas.width, canvas.height)
      gl.clear(gl.COLOR_BUFFER_BIT)
      for (const [page, part] of needed) drawScene(page, part, view, w, h)
      return true
    },
    dispose() {
      if (gl.isContextLost()) return
      for (const tex of textures) gl.deleteTexture(tex)
      for (const entry of programs) {
        if (!entry) continue
        gl.deleteShader(entry.vertex)
        gl.deleteProgram(entry.program)
      }
      gl.deleteShader(pixel)
      gl.deleteBuffer(corners)
      gl.deleteVertexArray(vao)
    },
  }
}
