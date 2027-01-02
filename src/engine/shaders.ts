export const FULLSCREEN_VERT = `#version 300 es
precision highp float;

const vec2 POS[3] = vec2[3](
  vec2(-1.0, -1.0),
  vec2( 3.0, -1.0),
  vec2(-1.0,  3.0)
);

out vec2 vUv;

void main() {
  vec2 p = POS[gl_VertexID];
  vUv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}
`;

export const KAWASE_FRAG = `#version 300 es
precision highp float;

uniform sampler2D uTex;
uniform vec2 uTexelSize;
uniform float uOffset;
uniform int uFirstPass;

in vec2 vUv;
out vec4 fragColor;

vec4 sampleSrc(vec2 uv) {
  vec2 clamped = clamp(uv, vec2(0.001), vec2(0.999));
  if (uFirstPass == 1) {
    // Flip Y (DXGI top-left -> WebGL bottom-left) and swizzle BGRA -> RGBA
    vec2 flipped = vec2(clamped.x, 1.0 - clamped.y);
    return texture(uTex, flipped).bgra;
  }
  return texture(uTex, clamped);
}

void main() {
  vec2 d = uTexelSize * uOffset;
  vec4 sum = sampleSrc(vUv) * 4.0;
  sum += sampleSrc(vUv - d);
  sum += sampleSrc(vUv + d);
  sum += sampleSrc(vUv + vec2(d.x, -d.y));
  sum += sampleSrc(vUv + vec2(-d.x, d.y));
  fragColor = vec4(sum.rgb / 8.0, 1.0);
}
`;

export const LIQUID_GLASS_FRAG = `#version 300 es
precision highp float;

uniform sampler2D uRawTex;
uniform sampler2D uBlurTex;
uniform vec2 uResolution;   // canvas physical pixels
uniform float uDpr;
uniform float uAvgLuma;
uniform float uHasFrame;
uniform vec4 uRoiRect;

// Up to 4 capsules: (x, y, width, height) in CSS px (top-left origin)
uniform vec4 uRects[4];
uniform float uRadii[4];
uniform float uTopFillets[4];
uniform float uBottomFillets[4];
uniform int uRectCount;
uniform float uSmoothK;
uniform vec4 uDockBulge; // (cx, radius, height, smoothK) in CSS px
uniform vec4 uMusicReactive; // (level 0..1, beat 0..1, phase radians, strength 0..1)
uniform vec4 uMusicBands;    // (bass, mid, treble, beat) 0..1
uniform vec4 uAdaptiveTint;  // (r, g, b, modeStrength): >0 album art, <0 live wallpaper blur
uniform vec4 uNotifPulse;    // (r, g, b, strength 0..1)
uniform float uNotifPhase;   // 0..1 sweep progress

// Liquid Glass optical parameters
uniform float uBlur;          // 0.1..2.8 (default 1.35)
uniform float uRefraction;    // 0.0..2.0 (default 1.15)
uniform float uChromatic;     // 0.0..2.0 (default 1.05)
uniform float uTintAlpha;     // 0.25..0.85 (default 0.58)
uniform float uRimStrength;   // 0.0..2.0 (default 1.05)
uniform float uSaturation;    // 0.5..2.0 (default 1.18)
uniform float uShadowStrength;// 0.0..1.5 (default 1.0)
uniform vec3 uTintColor;      // default vec3(0.055, 0.063, 0.088)

in vec2 vUv;
out vec4 fragColor;

float sdRoundedBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + vec2(r);
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

float sdTopFlushNotch(vec2 pxPos, vec4 rect, float rb, float f) {
  vec2 halfExt = rect.zw * 0.5;
  vec2 center = rect.xy + halfExt;
  if (f <= 0.5) {
    float rad = min(rb, min(halfExt.x, halfExt.y));
    return sdRoundedBox(pxPos - center, halfExt, rad);
  }

  float H = rect.w;
  float hw = halfExt.x;
  float fil = min(f, H * 0.45);
  float rBot = min(rb, min(hw, max(H - f, 1.0)));

  vec2 p = vec2(abs(pxPos.x - center.x), pxPos.y - rect.y);

  // Half-open body attached to y = 0 (no closed top edge) with rounded bottom corners
  vec2 q = vec2(p.x - (hw - rBot), p.y - (H - rBot));
  float dBody = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - rBot;

  // Concave quarter-circle fillet ears centered at (hw + fil, fil), tangent to y = 0 and x = hw
  vec2 c = vec2(hw + fil, fil);
  float dCircle = length(p - c) - fil;
  float dStrip = max(p.x - (hw + fil), p.y - fil);
  float dEar = max(dStrip, -dCircle);

  return min(dBody, dEar);
}

float sdBottomFlushNotch(vec2 pxPos, vec4 rect, float rt, float f) {
  vec2 halfExt = rect.zw * 0.5;
  vec2 center = rect.xy + halfExt;
  if (f <= 0.5) {
    float rad = min(rt, min(halfExt.x, halfExt.y));
    return sdRoundedBox(pxPos - center, halfExt, rad);
  }

  float H = rect.w;
  float hw = halfExt.x;
  float fil = min(f, H * 0.45);
  float rTop = min(rt, min(hw, max(H - f, 1.0)));

  // Mirror vertically relative to the bottom edge (y = rect.y + H)
  vec2 p = vec2(abs(pxPos.x - center.x), (rect.y + H) - pxPos.y);

  // Half-open body attached to bottom edge with rounded top corners
  vec2 q = vec2(p.x - (hw - rTop), p.y - (H - rTop));
  float dBody = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - rTop;

  // Concave quarter-circle fillet ears tangent to bottom edge and side wall
  vec2 c = vec2(hw + fil, fil);
  float dCircle = length(p - c) - fil;
  float dStrip = max(p.x - (hw + fil), p.y - fil);
  float dEar = max(dStrip, -dCircle);

  return min(dBody, dEar);
}

float sminPoly(float a, float b, float k) {
  if (k <= 0.001) return min(a, b);
  float h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);
  return mix(b, a, h) - k * h * (1.0 - h);
}

float sceneSdf(vec2 pxPos) {
  float d = 1e6;
  for (int i = 0; i < 4; i++) {
    if (i >= uRectCount) break;
    vec4 r = uRects[i] * uDpr;
    if (r.z <= 0.5 || r.w <= 0.5) continue;
    float di = (uBottomFillets[i] > 0.5)
      ? sdBottomFlushNotch(pxPos, r, uRadii[i] * uDpr, uBottomFillets[i] * uDpr)
      : sdTopFlushNotch(pxPos, r, uRadii[i] * uDpr, uTopFillets[i] * uDpr);

    // Liquid upward dock bulge on primary capsule when hovering icons
    if (i == 0 && uDockBulge.z > 0.25 && uDockBulge.y > 1.0) {
      float bCenterX = uDockBulge.x * uDpr;
      float bRadius = uDockBulge.y * uDpr;
      float bHeight = uDockBulge.z * uDpr;
      float bh = min(r.w * 0.48, bHeight + 12.0 * uDpr);
      float bw = max(bh, min(bRadius * 0.55, r.z * 0.42));
      float minCx = r.x + bw;
      float maxCx = r.x + r.z - bw;
      float cx = clamp(bCenterX, min(minCx, maxCx), max(minCx, maxCx));
      float cy = (r.y - bHeight) + bh;
      float bK = min(uDockBulge.w * uDpr, bHeight * 2.2);
      float dBulge = sdRoundedBox(pxPos - vec2(cx, cy), vec2(bw, bh), bh);
      di = sminPoly(di, dBulge, bK);
    }

    // Music-reactive organic liquid contour wave on primary capsule (driven by bass/mid/treble bands)
    if (
      i == 0 &&
      uMusicReactive.w > 0.001 &&
      (uMusicReactive.x > 0.002 ||
        uMusicReactive.y > 0.002 ||
        uMusicBands.x > 0.002 ||
        uMusicBands.y > 0.002 ||
        uMusicBands.z > 0.002 ||
        uMusicBands.w > 0.002)
    ) {
      float u = clamp((pxPos.x - r.x) / max(r.z, 1.0), 0.0, 1.0);
      float edgeMask = sin(u * 3.14159265);
      float flushGuard = 1.0;
      if (uTopFillets[0] > 0.5) {
        flushGuard *= smoothstep(0.0, 10.0 * uDpr, pxPos.y);
      }
      if (uBottomFillets[0] > 0.5) {
        flushGuard *= smoothstep(0.0, 10.0 * uDpr, uResolution.y - pxPos.y);
      }
      float tPhase = uMusicReactive.z;
      float mLevel = uMusicReactive.x;
      float mBeat = max(uMusicReactive.y, uMusicBands.w);
      float mStr = uMusicReactive.w;
      float bandBass = max(mLevel, uMusicBands.x);
      float bandMid = max(mLevel, uMusicBands.y);
      float bandTreble = uMusicBands.z;
      float w1 = sin(u * 12.56637 + tPhase * 3.4) * bandBass;
      float w2 = sin(u * 21.99115 - tPhase * 4.9 + 1.25) * 0.55 * bandMid;
      float w3 = cos(u * 6.283185 + tPhase * 2.0) * 0.40 * bandTreble;
      float ripple = w1 * 0.52 + w2 * 0.34 + w3 * 0.30;
      float ampPx = (3.0 + mBeat * 4.6) * mStr * uDpr;
      float breathePx = mBeat * 2.2 * mStr * uDpr;
      di -= (ripple * ampPx + breathePx) * edgeMask * flushGuard;
    }

    d = (i == 0) ? di : sminPoly(d, di, uSmoothK * uDpr);
  }
  return d;
}

vec2 sceneNormal(vec2 pxPos) {
  float e = 1.5;
  float dx = sceneSdf(pxPos + vec2(e, 0.0)) - sceneSdf(pxPos - vec2(e, 0.0));
  float dy = sceneSdf(pxPos + vec2(0.0, e)) - sceneSdf(pxPos - vec2(0.0, e));
  vec2 g = vec2(dx, dy);
  float len = length(g);
  return len > 1e-4 ? g / len : vec2(0.0, -1.0);
}

vec3 sampleSharp(vec2 uv) {
  if (uHasFrame < 0.5) {
    return vec3(0.0);
  }
  vec2 clamped = clamp(uv, vec2(0.001), vec2(0.999));
  return texture(uRawTex, clamped).bgra.rgb;
}

vec3 sampleBlur(vec2 uv) {
  if (uHasFrame < 0.5) {
    return vec3(0.0);
  }
  vec2 clamped = clamp(uv, vec2(0.001), vec2(0.999));
  return texture(uBlurTex, clamped).rgb;
}

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

void main() {
  if (uRectCount <= 0 || uHasFrame < 0.5) {
    fragColor = vec4(0.0);
    return;
  }

  // Convert gl_FragCoord (bottom-left) to top-left physical px matching uRects * uDpr
  vec2 pxPos = vec2(gl_FragCoord.x, uResolution.y - gl_FragCoord.y);
  float d = sceneSdf(pxPos);

  // Outside shape: crisp anti-aliased falloff + soft ambient downward shadow
  if (d > 1.0) {
    float shadowDist = sceneSdf(pxPos - vec2(0.0, 6.0 * uDpr));
    float shadow = exp(-max(shadowDist, 0.0) / (15.0 * uDpr)) * (0.40 * uShadowStrength);
    float edgeFade = smoothstep(26.0 * uDpr, 0.0, d);
    float shadowAlpha = clamp(shadow * edgeFade, 0.0, 1.0);
    vec3 shadowCol = vec3(0.0);
    if (uNotifPulse.w > 0.002 && uRectCount > 0) {
      float pulseHalo = exp(-max(d, 0.0) / (9.0 * uDpr)) * smoothstep(24.0 * uDpr, 0.0, d);
      float haloAlpha = clamp(pulseHalo * uNotifPulse.w * 0.42, 0.0, 0.65);
      vec3 outCol = uNotifPulse.rgb * haloAlpha;
      float outA = clamp(shadowAlpha + haloAlpha, 0.0, 1.0);
      fragColor = vec4(outCol, outA);
      return;
    }
    fragColor = vec4(shadowCol * shadowAlpha, shadowAlpha);
    return;
  }

  float mask = smoothstep(1.0, -1.0, d);
  vec2 n = sceneNormal(pxPos);

  // Curved glass lens bezel profile
  float bezelWidth = 28.0 * uDpr;
  float edgeT = clamp(1.0 - (-d) / bezelWidth, 0.0, 1.0);
  float lensCurve = pow(edgeT, 2.0);
  float caCurve = pow(edgeT, 1.35);

  // Subtle beat-driven boost to refraction and chromatic dispersion (+ treble shimmer)
  float mStrClamp = clamp(uMusicReactive.w, 0.0, 1.0);
  float musicBeatFx = clamp(max(uMusicReactive.y, uMusicBands.w), 0.0, 1.0) * mStrClamp;
  float dynRefraction = uRefraction * (1.0 + musicBeatFx * 0.28);
  float dynChromatic = uChromatic + musicBeatFx * 0.32 + clamp(uMusicBands.z, 0.0, 1.0) * 0.22 * mStrClamp;

  // Snell-style refractive UV displacement + physical RGB chromatic dispersion
  vec2 uvTopLeft = vec2(vUv.x, 1.0 - vUv.y);
  vec2 refractPx = -n * lensCurve * (16.0 * dynRefraction * uDpr);
  vec2 refractUv = refractPx / uResolution;
  float caGate = step(0.001, dynChromatic);
  vec2 caOffset = -n * (caCurve * 11.0 + 1.2) * dynChromatic * caGate * uDpr / uResolution;

  // Sample crisp refracted bezel + Dual-Kawase blurred core through dynamic backdrop ROI
  vec2 roiMin = uRoiRect.xy;
  vec2 roiSize = max(uRoiRect.zw, vec2(0.001));
  vec2 texUvTopLeft = (uvTopLeft - roiMin) / roiSize;
  vec2 refractTexUv = refractUv / roiSize;
  vec2 caTexUv = caOffset / roiSize;

  vec3 sharpRefract;
  sharpRefract.r = sampleSharp(texUvTopLeft + refractTexUv + caTexUv).r;
  sharpRefract.g = sampleSharp(texUvTopLeft + refractTexUv).g;
  sharpRefract.b = sampleSharp(texUvTopLeft + refractTexUv - caTexUv).b;

  vec2 blurUv = vec2(texUvTopLeft.x, 1.0 - texUvTopLeft.y);
  vec2 blurRefractUv = vec2(refractTexUv.x, -refractTexUv.y);
  vec2 blurCaUv = vec2(caTexUv.x, -caTexUv.y);
  vec3 blurred;
  blurred.r = sampleBlur(blurUv + blurRefractUv + blurCaUv).r;
  blurred.g = sampleBlur(blurUv + blurRefractUv).g;
  blurred.b = sampleBlur(blurUv + blurRefractUv - blurCaUv).b;

  // Crystal-clear interior at low uBlur (0.10..0.55) + crisp optical edge/CA preservation
  float coreSharpMix = 1.0 - smoothstep(0.08, 0.55, uBlur);
  float sharpWeight = clamp(
    max(coreSharpMix, lensCurve * 0.68 + caCurve * 0.22 * min(dynChromatic, 1.0)),
    0.0,
    0.96
  );
  vec3 glassBg = mix(blurred, sharpRefract, sharpWeight);

  // Subtle saturation boost so colors glow nicely through dark liquid glass
  float bgLum = dot(glassBg, vec3(0.2126, 0.7152, 0.0722));
  glassBg = mix(vec3(bgLum), glassBg, uSaturation);

  // Adaptive dark obsidian liquid-glass tint (slightly lighter on curved rim to reveal refraction/CA)
  float adaptiveBoost = smoothstep(0.45, 0.85, uAvgLuma) * 0.16;
  float alpha = clamp(uTintAlpha + adaptiveBoost, 0.25, 0.88);
  float edgeAlpha = alpha * (1.0 - lensCurve * 0.32);
  vec3 tintColor = uTintColor;
  vec3 rimColor = vec3(0.86, 0.91, 1.0);
  if (uAdaptiveTint.w > 0.001) {
    float tMix = clamp(uAdaptiveTint.w, 0.0, 0.45);
    tintColor = mix(tintColor, uAdaptiveTint.rgb * 0.42, tMix);
    rimColor = mix(rimColor, clamp(uAdaptiveTint.rgb * 1.15, 0.0, 1.0), clamp(uAdaptiveTint.w * 0.9, 0.0, 0.42));
  } else if (uAdaptiveTint.w < -0.001) {
    float wMix = clamp(-uAdaptiveTint.w, 0.0, 0.45);
    vec3 wpSample = (
      sampleBlur(vec2(0.25, 0.5)) +
      sampleBlur(vec2(0.5, 0.5)) +
      sampleBlur(vec2(0.75, 0.5))
    ) / 3.0;
    float wpLum = dot(wpSample, vec3(0.2126, 0.7152, 0.0722));
    vec3 wpSat = clamp(mix(vec3(wpLum), wpSample, 1.35), 0.0, 1.0);
    tintColor = mix(tintColor, wpSat * 0.42, wMix);
    rimColor = mix(rimColor, clamp(wpSat * 1.15, 0.0, 1.0), clamp(wMix * 0.9, 0.0, 0.42));
  }
  vec3 color = mix(glassBg, tintColor, edgeAlpha);

  // Directional Fresnel specular rim highlight + prismatic RGB dispersion proportional to dynChromatic
  float topLeftBias = clamp(dot(-n, normalize(vec2(-0.65, -0.75))) * 0.5 + 0.5, 0.15, 1.0);
  float outerRimG = exp(-abs(d) / (1.35 * uDpr));
  float rimShift = 1.2 * dynChromatic * uDpr;
  float outerRimR = exp(-abs(d + rimShift) / (1.55 * uDpr));
  float outerRimB = exp(-abs(d - rimShift) / (1.55 * uDpr));
  float innerSheen = smoothstep(bezelWidth, 0.0, -d) * 0.08;

  vec3 rimChannels = vec3(outerRimR, outerRimG, outerRimB) * (0.24 + 0.34 * topLeftBias);
  vec3 neutralRim = vec3(outerRimG * (0.24 + 0.34 * topLeftBias));
  float caBlend = clamp(dynChromatic * 0.65, 0.0, 1.0);
  vec3 rimCombined = (mix(neutralRim, rimChannels, caBlend) + vec3(innerSheen * topLeftBias)) * uRimStrength;

  // Prismatic warm/cool fringe glints on curved edge when dynChromatic > 0
  float prismEdge = exp(-abs(d + 1.8 * uDpr) / (3.4 * uDpr)) * (0.14 * dynChromatic * uRimStrength);
  float angleBias = dot(n, normalize(vec2(0.7, -0.7)));
  vec3 prismTint = mix(vec3(0.22, 0.72, 1.0), vec3(1.0, 0.42, 0.25), clamp(angleBias * 0.5 + 0.5, 0.0, 1.0));

  // Attenuate specular rim near screen top/bottom edges for flush notch styles
  float hasTopFlush = 0.0;
  float hasBottomFlush = 0.0;
  for (int i = 0; i < 4; i++) {
    if (i >= uRectCount) break;
    if (uTopFillets[i] > 0.5) hasTopFlush = 1.0;
    if (uBottomFillets[i] > 0.5) hasBottomFlush = 1.0;
  }
  float rimMask = mix(1.0, smoothstep(0.0, 4.0 * uDpr, pxPos.y), hasTopFlush)
    * mix(1.0, smoothstep(0.0, 4.0 * uDpr, uResolution.y - pxPos.y), hasBottomFlush);

  // Cool white specular highlight (adaptively tinted when active) + prismatic dispersion
  color += (rimColor * rimCombined + prismTint * prismEdge) * rimMask;

  // Chromatic glass pulse when a notification arrives (0 cost when uNotifPulse.w <= 0.002)
  if (uNotifPulse.w > 0.002 && uRectCount > 0) {
    vec4 r0 = uRects[0] * uDpr;
    vec2 c0 = r0.xy + r0.zw * 0.5;
    vec2 rel = (pxPos - c0) / max(r0.zw * 0.5, vec2(1.0));
    float ang = atan(rel.y, rel.x);
    float wave = 0.55 + 0.45 * cos(ang - uNotifPhase * 6.2831853);
    float pulseRim = exp(-abs(d) / (3.2 * uDpr));
    float pulseInner = smoothstep(26.0 * uDpr, 0.0, -d) * 0.22;
    float pAmp = uNotifPulse.w * wave * rimMask;
    vec3 prismShift = mix(
      uNotifPulse.rgb,
      vec3(1.0, 0.98, 1.0),
      clamp(pulseRim * 0.42, 0.0, 0.42)
    );
    color += prismShift * (pulseRim * 0.92 + pulseInner) * pAmp;
  }

  // Micro-dither to eliminate 8-bit gradient banding on dark glass
  float dither = (hash12(gl_FragCoord.xy) - 0.5) / 255.0;
  color = clamp(color + dither, 0.0, 1.0);

  // Premultiplied alpha output for WebGL transparent canvas
  fragColor = vec4(color * mask, mask);
}
`;
