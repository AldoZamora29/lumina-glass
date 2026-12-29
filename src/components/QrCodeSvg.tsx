import { useMemo } from "react";

interface VersionSpec {
  version: number;
  size: number;
  dataCodewords: number;
  ecPerBlock: number;
  numBlocks: number;
  blockDataLen: number;
  maxBytes: number;
  alignCenters: number[];
}

// ISO/IEC 18004 Tables 9, 13 & E.1 for Error Correction Level L, Byte Mode (versions 1-6)
const VERSION_SPECS: VersionSpec[] = [
  { version: 1, size: 21, dataCodewords: 19, ecPerBlock: 7, numBlocks: 1, blockDataLen: 19, maxBytes: 17, alignCenters: [] },
  { version: 2, size: 25, dataCodewords: 34, ecPerBlock: 10, numBlocks: 1, blockDataLen: 34, maxBytes: 32, alignCenters: [6, 18] },
  { version: 3, size: 29, dataCodewords: 55, ecPerBlock: 15, numBlocks: 1, blockDataLen: 55, maxBytes: 53, alignCenters: [6, 22] },
  { version: 4, size: 33, dataCodewords: 80, ecPerBlock: 20, numBlocks: 1, blockDataLen: 80, maxBytes: 78, alignCenters: [6, 26] },
  { version: 5, size: 37, dataCodewords: 108, ecPerBlock: 26, numBlocks: 1, blockDataLen: 108, maxBytes: 106, alignCenters: [6, 30] },
  { version: 6, size: 41, dataCodewords: 136, ecPerBlock: 18, numBlocks: 2, blockDataLen: 68, maxBytes: 134, alignCenters: [6, 34] },
];

// Format info for ECL = L (01), Mask = 0 (000), BCH(15,5) XOR 0x5412 => 0x77C4
const FORMAT_INFO_L_MASK0 = 0x77c4;

// Precomputed GF(256) log/exp tables with primitive polynomial 0x11d
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEc(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

function encodeQrMatrix(text: string): boolean[][] | null {
  const bytes = new TextEncoder().encode(text);
  const spec = VERSION_SPECS.find((s) => bytes.length <= s.maxBytes);
  if (!spec) return null;

  // Build data bit stream: Byte mode (0100) + 8-bit length + UTF-8 bytes + terminator + pad
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >>> i) & 1);
    }
  };

  pushBits(0b0100, 4);
  pushBits(bytes.length, 8);
  for (let i = 0; i < bytes.length; i++) {
    pushBits(bytes[i], 8);
  }

  const maxBits = spec.dataCodewords * 8;
  const termLen = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < termLen; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataCw = new Uint8Array(spec.dataCodewords);
  const rawBytes = bits.length / 8;
  for (let i = 0; i < rawBytes; i++) {
    let b = 0;
    for (let j = 0; j < 8; j++) {
      b = (b << 1) | bits[i * 8 + j];
    }
    dataCw[i] = b;
  }

  const padBytes = [0xec, 0x11];
  for (let i = rawBytes, p = 0; i < spec.dataCodewords; i++, p = (p + 1) & 1) {
    dataCw[i] = padBytes[p];
  }

  // Split into RS blocks (1 block for V1-V5, 2 blocks for V6) and compute EC
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  for (let b = 0; b < spec.numBlocks; b++) {
    const start = b * spec.blockDataLen;
    const block = dataCw.subarray(start, start + spec.blockDataLen);
    dataBlocks.push(block);
    ecBlocks.push(rsComputeEc(block, spec.ecPerBlock));
  }

  // Interleave data codewords, then EC codewords
  const finalBits: number[] = [];
  const pushByte = (byte: number) => {
    for (let i = 7; i >= 0; i--) finalBits.push((byte >>> i) & 1);
  };
  for (let i = 0; i < spec.blockDataLen; i++) {
    for (let b = 0; b < spec.numBlocks; b++) {
      pushByte(dataBlocks[b][i]);
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (let b = 0; b < spec.numBlocks; b++) {
      pushByte(ecBlocks[b][i]);
    }
  }

  // Initialize module grid & function mask
  const n = spec.size;
  const modules: boolean[][] = Array.from({ length: n }, () => Array<boolean>(n).fill(false));
  const isFunc: boolean[][] = Array.from({ length: n }, () => Array<boolean>(n).fill(false));

  const setModule = (r: number, c: number, dark: boolean, func = true) => {
    if (r < 0 || r >= n || c < 0 || c >= n) return;
    modules[r][c] = dark;
    if (func) isFunc[r][c] = true;
  };

  // Finder patterns + 1-module white separator
  const placeFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= n || c < 0 || c >= n) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const inRing = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setModule(r, c, inOuter && (inRing || inCore), true);
      }
    }
  };
  placeFinder(0, 0);
  placeFinder(0, n - 7);
  placeFinder(n - 7, 0);

  // Timing patterns
  for (let i = 8; i < n - 8; i++) {
    const dark = i % 2 === 0;
    setModule(6, i, dark, true);
    setModule(i, 6, dark, true);
  }

  // Alignment patterns (V2-V6)
  for (const rCenter of spec.alignCenters) {
    for (const cCenter of spec.alignCenters) {
      if (isFunc[rCenter][cCenter]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setModule(rCenter + dr, cCenter + dc, dist !== 1, true);
        }
      }
    }
  }

  // Dark module
  setModule(4 * spec.version + 9, 8, true, true);

  // Reserve format info cells before zigzag placement
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      if (!isFunc[8][i]) setModule(8, i, false, true);
      if (!isFunc[i][8]) setModule(i, 8, false, true);
    }
  }
  for (let i = 0; i < 8; i++) {
    setModule(8, n - 1 - i, false, true);
  }
  for (let i = 0; i < 7; i++) {
    setModule(n - 1 - i, 8, false, true);
  }

  // Zigzag data placement with Mask 0: (r + c) % 2 === 0
  let bitIdx = 0;
  let upward = true;
  for (let col = n - 1; col >= 1; col -= 2) {
    if (col === 6) col = 5;
    for (let step = 0; step < n; step++) {
      const r = upward ? n - 1 - step : step;
      for (let offset = 0; offset < 2; offset++) {
        const c = col - offset;
        if (isFunc[r][c]) continue;
        const rawBit = bitIdx < finalBits.length ? finalBits[bitIdx] : 0;
        bitIdx += 1;
        const masked = ((r + c) & 1) === 0 ? rawBit ^ 1 : rawBit;
        modules[r][c] = masked === 1;
      }
    }
    upward = !upward;
  }

  // Write format info (both copies, bit 14 = MSB, bit 0 = LSB)
  const fmtBit = (i: number) => ((FORMAT_INFO_L_MASK0 >>> i) & 1) === 1;

  // Copy 1: around top-left finder
  const copy1Row8Cols = [0, 1, 2, 3, 4, 5, 7, 8];
  for (let idx = 0; idx < 8; idx++) {
    modules[8][copy1Row8Cols[idx]] = fmtBit(14 - idx);
  }
  const copy1Col8Rows = [7, 5, 4, 3, 2, 1, 0];
  for (let idx = 0; idx < 7; idx++) {
    modules[copy1Col8Rows[idx]][8] = fmtBit(6 - idx);
  }

  // Copy 2: bottom-left vertical (bits 14..8) & top-right horizontal (bits 7..0)
  for (let idx = 0; idx < 7; idx++) {
    modules[n - 1 - idx][8] = fmtBit(14 - idx);
  }
  for (let idx = 0; idx < 8; idx++) {
    modules[8][n - 8 + idx] = fmtBit(7 - idx);
  }

  return modules;
}

export function QrCodeSvg({ value, size = 136 }: { value: string; size?: number }) {
  const matrix = useMemo(() => encodeQrMatrix(value), [value]);

  if (!matrix) {
    return (
      <div
        style={{
          width: size,
          height: size,
          borderRadius: 12,
          background: "rgba(255, 255, 255, 0.08)",
          border: "1px solid rgba(255, 255, 255, 0.14)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          textAlign: "center",
          padding: 10,
          boxSizing: "border-box",
          fontSize: 10.5,
          color: "rgba(255, 255, 255, 0.72)",
        }}
      >
        URL demasiado larga para QR (máx. 134 bytes)
      </div>
    );
  }

  const quiet = 4;
  const total = matrix.length + quiet * 2;

  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${total} ${total}`}
      shapeRendering="geometricPrecision"
      role="img"
      aria-label={`Código QR para ${value}`}
      style={{
        display: "block",
        borderRadius: 10,
        background: "#ffffff",
      }}
    >
      <rect x={0} y={0} width={total} height={total} fill="#ffffff" />
      <g fill="#0b1220">
        {matrix.map((row, r) =>
          row.map((dark, c) =>
            dark ? (
              <rect
                key={`${r}-${c}`}
                x={c + quiet}
                y={r + quiet}
                width={1}
                height={1}
                rx={0.22}
                ry={0.22}
              />
            ) : null
          )
        )}
      </g>
    </svg>
  );
}
