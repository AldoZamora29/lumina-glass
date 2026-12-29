import type { ResolvedLanguage } from "../../shared/i18n";

export interface CalcResult {
  expression: string;
  result: string;
  subtitle: string;
  colorHex?: string;
}

function formatNumber(val: number): string {
  if (!Number.isFinite(val)) return "";
  if (Math.abs(val) < 1e-12) return "0";
  const rounded = Number(val.toPrecision(12));
  if (Math.abs(rounded) >= 1e12 || (Math.abs(rounded) > 0 && Math.abs(rounded) < 1e-6)) {
    return rounded.toExponential(4);
  }
  return rounded.toLocaleString("en-US", {
    maximumFractionDigits: 6,
    useGrouping: false,
  });
}

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function tryColorConversion(query: string): CalcResult | null {
  const hexMatch = query.match(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})(?:\s+(?:a|to|en|in)\s+rgb)?$/i);
  if (hexMatch) {
    let rawHex = hexMatch[1];
    if (rawHex.length === 3) {
      rawHex = rawHex[0] + rawHex[0] + rawHex[1] + rawHex[1] + rawHex[2] + rawHex[2];
    }
    const r = parseInt(rawHex.slice(0, 2), 16);
    const g = parseInt(rawHex.slice(2, 4), 16);
    const b = parseInt(rawHex.slice(4, 6), 16);
    const normalizedHex = `#${rawHex.toLowerCase()}`;
    return {
      expression: query,
      result: `rgb(${r}, ${g}, ${b})`,
      subtitle: `Color HEX ${normalizedHex.toUpperCase()} → RGB`,
      colorHex: normalizedHex,
    };
  }

  const rgbMatch = query.match(
    /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)(?:\s+(?:a|to|en|in)\s+hex)?$/i
  );
  if (rgbMatch) {
    const r = clampByte(Number(rgbMatch[1]));
    const g = clampByte(Number(rgbMatch[2]));
    const b = clampByte(Number(rgbMatch[3]));
    const hex = `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
    return {
      expression: query,
      result: hex,
      subtitle: `Color rgb(${r}, ${g}, ${b}) → HEX`,
      colorHex: hex,
    };
  }

  return null;
}

function tryNumberBaseConversion(query: string, lang: ResolvedLanguage): CalcResult | null {
  const isEn = lang === "en";
  const hexMatch = query.match(/^0x([0-9a-fA-F]+)(?:\s+(?:a|to|en|in)\s+(dec|decimal|bin|binario|binary))?$/i);
  if (hexMatch) {
    const n = parseInt(hexMatch[1], 16);
    if (!Number.isSafeInteger(n)) return null;
    const target = (hexMatch[2] ?? "dec").toLowerCase();
    const bin = n.toString(2);
    if (target.startsWith("bin")) {
      return {
        expression: `0x${hexMatch[1].toUpperCase()}`,
        result: `0b${bin}`,
        subtitle: isEn
          ? `Hex → Binary · Decimal: ${n}`
          : `Hex → Binario · Decimal: ${n}`,
      };
    }
    return {
      expression: `0x${hexMatch[1].toUpperCase()}`,
      result: String(n),
      subtitle: isEn
        ? `Hex → Decimal · Binary: ${bin}`
        : `Hex → Decimal · Binario: ${bin}`,
    };
  }

  const binMatch = query.match(/^0b([01]+)(?:\s+(?:a|to|en|in)\s+(dec|decimal|hex|hexadecimal))?$/i);
  if (binMatch) {
    const n = parseInt(binMatch[1], 2);
    if (!Number.isSafeInteger(n)) return null;
    const target = (binMatch[2] ?? "dec").toLowerCase();
    const hex = n.toString(16).toUpperCase();
    if (target.startsWith("hex")) {
      return {
        expression: `0b${binMatch[1]}`,
        result: `0x${hex}`,
        subtitle: isEn
          ? `Binary → Hex · Decimal: ${n}`
          : `Binario → Hex · Decimal: ${n}`,
      };
    }
    return {
      expression: `0b${binMatch[1]}`,
      result: String(n),
      subtitle: isEn
        ? `Binary → Decimal · Hex: 0x${hex}`
        : `Binario → Decimal · Hex: 0x${hex}`,
    };
  }

  return null;
}

function tryPercentagePhrase(query: string, lang: ResolvedLanguage): CalcResult | null {
  const isEn = lang === "en";
  const pctOfMatch = query.match(
    /^(-?\d+(?:\.\d+)?)\s*%\s+(?:de|of)\s+(-?\d+(?:\.\d+)?)$/i
  );
  if (pctOfMatch) {
    const pct = Number(pctOfMatch[1]);
    const base = Number(pctOfMatch[2]);
    if (!Number.isFinite(pct) || !Number.isFinite(base)) return null;
    const value = (pct / 100) * base;
    return {
      expression: isEn ? `${pct}% of ${base}` : `${pct}% de ${base}`,
      result: formatNumber(value),
      subtitle: isEn
        ? `Percentage · (${pct} / 100) × ${base}`
        : `Porcentaje · (${pct} / 100) × ${base}`,
    };
  }

  const addSubPctMatch = query.match(
    /^(-?\d+(?:\.\d+)?)\s*([+-])\s*(\d+(?:\.\d+)?)\s*%$/i
  );
  if (addSubPctMatch) {
    const base = Number(addSubPctMatch[1]);
    const op = addSubPctMatch[2];
    const pct = Number(addSubPctMatch[3]);
    if (!Number.isFinite(base) || !Number.isFinite(pct)) return null;
    const delta = (pct / 100) * base;
    const value = op === "+" ? base + delta : base - delta;
    return {
      expression: `${base} ${op} ${pct}%`,
      result: formatNumber(value),
      subtitle: isEn
        ? `Percentage adjustment (${op}${formatNumber(delta)})`
        : `Ajuste porcentual (${op}${formatNumber(delta)})`,
    };
  }

  return null;
}

interface UnitConversionRule {
  from: string;
  to: string;
  convert: (v: number) => number;
  label: string;
  labelEn: string;
  note?: string;
  noteEn?: string;
}

const USD_MXN_RATE = 19.5;

const UNIT_RULES: UnitConversionRule[] = [
  { from: "km", to: "mi", convert: (v) => v * 0.621371192, label: "Kilómetros → Millas", labelEn: "Kilometers → Miles" },
  { from: "mi", to: "km", convert: (v) => v * 1.609344, label: "Millas → Kilómetros", labelEn: "Miles → Kilometers" },
  { from: "m", to: "ft", convert: (v) => v * 3.280839895, label: "Metros → Pies", labelEn: "Meters → Feet" },
  { from: "ft", to: "m", convert: (v) => v * 0.3048, label: "Pies → Metros", labelEn: "Feet → Meters" },
  { from: "cm", to: "in", convert: (v) => v * 0.393700787, label: "Centímetros → Pulgadas", labelEn: "Centimeters → Inches" },
  { from: "in", to: "cm", convert: (v) => v * 2.54, label: "Pulgadas → Centímetros", labelEn: "Inches → Centimeters" },
  { from: "kg", to: "lb", convert: (v) => v * 2.204622622, label: "Kilogramos → Libras", labelEn: "Kilograms → Pounds" },
  { from: "lb", to: "kg", convert: (v) => v * 0.45359237, label: "Libras → Kilogramos", labelEn: "Pounds → Kilograms" },
  { from: "c", to: "f", convert: (v) => v * 1.8 + 32, label: "Celsius → Fahrenheit", labelEn: "Celsius → Fahrenheit" },
  { from: "f", to: "c", convert: (v) => (v - 32) / 1.8, label: "Fahrenheit → Celsius", labelEn: "Fahrenheit → Celsius" },
  { from: "gb", to: "mb", convert: (v) => v * 1024, label: "GB → MB (binario)", labelEn: "GB → MB (binary)" },
  { from: "mb", to: "gb", convert: (v) => v / 1024, label: "MB → GB (binario)", labelEn: "MB → GB (binary)" },
  { from: "mb", to: "kb", convert: (v) => v * 1024, label: "MB → KB (binario)", labelEn: "MB → KB (binary)" },
  { from: "kb", to: "mb", convert: (v) => v / 1024, label: "KB → MB (binario)", labelEn: "KB → MB (binary)" },
  {
    from: "usd",
    to: "mxn",
    convert: (v) => v * USD_MXN_RATE,
    label: "USD → MXN",
    labelEn: "USD → MXN",
    note: "Tipo de cambio aproximado ~19.5 MXN",
    noteEn: "Approx. exchange rate ~19.5 MXN",
  },
  {
    from: "mxn",
    to: "usd",
    convert: (v) => v / USD_MXN_RATE,
    label: "MXN → USD",
    labelEn: "MXN → USD",
    note: "Tipo de cambio aproximado ~19.5 MXN",
    noteEn: "Approx. exchange rate ~19.5 MXN",
  },
];

const DEFAULT_UNIT_TARGET: Record<string, string> = {
  km: "mi",
  mi: "km",
  m: "ft",
  ft: "m",
  cm: "in",
  in: "cm",
  kg: "lb",
  lb: "kg",
  c: "f",
  f: "c",
  gb: "mb",
  mb: "kb",
  kb: "mb",
  usd: "mxn",
  mxn: "usd",
};

function normalizeUnit(u: string): string {
  const s = u.toLowerCase().replace(/^°/, "");
  if (s === "lbs") return "lb";
  if (s === "kgs") return "kg";
  if (s === "kms") return "km";
  if (s === "cms") return "cm";
  if (s === "miles" || s === "millas") return "mi";
  if (s === "feet" || s === "pies") return "ft";
  if (s === "inches" || s === "pulgadas" || s === "pulg") return "in";
  if (s === "meters" || s === "metros") return "m";
  if (s === "celsius") return "c";
  if (s === "fahrenheit") return "f";
  if (s === "dlls" || s === "dolares" || s === "dólares") return "usd";
  if (s === "pesos") return "mxn";
  return s;
}

function formatUnitSuffix(u: string): string {
  if (u === "c") return "°C";
  if (u === "f") return "°F";
  if (u === "gb" || u === "mb" || u === "kb" || u === "usd" || u === "mxn") {
    return u.toUpperCase();
  }
  return u;
}

function tryUnitConversion(query: string, lang: ResolvedLanguage): CalcResult | null {
  const m = query.match(
    /^(-?\d+(?:\.\d+)?)\s*(°?[a-zA-ZáéíóúÁÉÍÓÚ]+)(?:\s+(?:a|to|en|in)\s+(°?[a-zA-ZáéíóúÁÉÍÓÚ]+))?$/i
  );
  if (!m) return null;

  const val = Number(m[1]);
  if (!Number.isFinite(val)) return null;
  const from = normalizeUnit(m[2]);
  const to = m[3] ? normalizeUnit(m[3]) : DEFAULT_UNIT_TARGET[from];
  if (!to) return null;

  const rule = UNIT_RULES.find((r) => r.from === from && r.to === to);
  if (!rule) return null;

  const outVal = rule.convert(val);
  const displayResult =
    rule.to === "usd" || rule.to === "mxn"
      ? `${outVal.toFixed(2)} ${formatUnitSuffix(rule.to)}`
      : `${formatNumber(outVal)} ${formatUnitSuffix(rule.to)}`;

  const label = lang === "en" ? rule.labelEn : rule.label;
  const note = lang === "en" ? rule.noteEn : rule.note;

  return {
    expression: `${val} ${formatUnitSuffix(rule.from)} → ${formatUnitSuffix(rule.to)}`,
    result: displayResult,
    subtitle: note ? `${label} · ${note}` : label,
  };
}

// Safe recursive-descent math parser (no eval / no Function)
type Token =
  | { type: "num"; value: number }
  | { type: "ident"; value: string }
  | { type: "op"; value: string }
  | { type: "lparen" }
  | { type: "rparen" };

function tokenize(input: string): Token[] | null {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if ((ch >= "0" && ch <= "9") || ch === ".") {
      let end = i;
      let dotCount = 0;
      while (end < input.length && ((input[end] >= "0" && input[end] <= "9") || input[end] === ".")) {
        if (input[end] === ".") dotCount += 1;
        if (dotCount > 1) return null;
        end += 1;
      }
      const numStr = input.slice(i, end);
      if (numStr === ".") return null;
      tokens.push({ type: "num", value: Number(numStr) });
      i = end;
      continue;
    }
    if ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z")) {
      let end = i;
      while (end < input.length && ((input[end] >= "a" && input[end] <= "z") || (input[end] >= "A" && input[end] <= "Z"))) {
        end += 1;
      }
      tokens.push({ type: "ident", value: input.slice(i, end).toLowerCase() });
      i = end;
      continue;
    }
    if (ch === "(") {
      tokens.push({ type: "lparen" });
      i += 1;
      continue;
    }
    if (ch === ")") {
      tokens.push({ type: "rparen" });
      i += 1;
      continue;
    }
    if ("+-*/^%".includes(ch)) {
      tokens.push({ type: "op", value: ch });
      i += 1;
      continue;
    }
    if (ch === "×") {
      tokens.push({ type: "op", value: "*" });
      i += 1;
      continue;
    }
    if (ch === "÷") {
      tokens.push({ type: "op", value: "/" });
      i += 1;
      continue;
    }
    return null;
  }
  return tokens;
}

function parseMathExpression(input: string): number | null {
  const tokens = tokenize(input);
  if (!tokens || tokens.length === 0) return null;

  // Avoid echoing lone numbers or unknown single identifiers as calculator results
  const hasOperatorOrFunc = tokens.some(
    (t) =>
      t.type === "op" ||
      t.type === "lparen" ||
      (t.type === "ident" && (t.value === "pi" || t.value === "e"))
  );
  if (!hasOperatorOrFunc) return null;

  let pos = 0;
  const peek = (): Token | undefined => tokens[pos];
  const consume = (): Token => tokens[pos++];

  const parseExpr = (): number => {
    let left = parseTerm();
    while (true) {
      const tok = peek();
      if (tok && tok.type === "op" && (tok.value === "+" || tok.value === "-")) {
        consume();
        const right = parseTerm();
        left = tok.value === "+" ? left + right : left - right;
      } else {
        break;
      }
    }
    return left;
  };

  const parseTerm = (): number => {
    let left = parsePower();
    while (true) {
      const tok = peek();
      if (tok && tok.type === "op" && (tok.value === "*" || tok.value === "/" || tok.value === "%")) {
        consume();
        const right = parsePower();
        if (tok.value === "*") {
          left *= right;
        } else if (tok.value === "/") {
          if (right === 0) throw new Error("Division by zero");
          left /= right;
        } else {
          if (right === 0) throw new Error("Modulo by zero");
          left %= right;
        }
      } else {
        break;
      }
    }
    return left;
  };

  const parsePower = (): number => {
    const base = parseUnary();
    const tok = peek();
    if (tok && tok.type === "op" && tok.value === "^") {
      consume();
      const exp = parsePower(); // right-associative
      return Math.pow(base, exp);
    }
    return base;
  };

  const parseUnary = (): number => {
    const tok = peek();
    if (tok && tok.type === "op" && (tok.value === "+" || tok.value === "-")) {
      consume();
      const val = parseUnary();
      return tok.value === "-" ? -val : val;
    }
    return parsePrimary();
  };

  const parsePrimary = (): number => {
    const tok = peek();
    if (!tok) throw new Error("Unexpected end");

    if (tok.type === "num") {
      consume();
      return tok.value;
    }

    if (tok.type === "lparen") {
      consume();
      const val = parseExpr();
      const close = peek();
      if (!close || close.type !== "rparen") {
        throw new Error("Missing closing paren");
      }
      consume();
      return val;
    }

    if (tok.type === "ident") {
      consume();
      if (tok.value === "pi") return Math.PI;
      if (tok.value === "e") return Math.E;
      if (tok.value === "sqrt" || tok.value === "abs") {
        const open = peek();
        if (!open || open.type !== "lparen") {
          throw new Error("Expected '(' after function");
        }
        consume();
        const arg = parseExpr();
        const close = peek();
        if (!close || close.type !== "rparen") {
          throw new Error("Expected ')' after argument");
        }
        consume();
        if (tok.value === "sqrt") {
          if (arg < 0) throw new Error("Negative sqrt");
          return Math.sqrt(arg);
        }
        return Math.abs(arg);
      }
      throw new Error(`Unknown identifier: ${tok.value}`);
    }

    throw new Error("Unexpected token");
  };

  try {
    const result = parseExpr();
    if (pos !== tokens.length) return null;
    if (!Number.isFinite(result)) return null;
    return result;
  } catch {
    return null;
  }
}

export function evaluateSpotlightQuery(
  raw: string,
  lang: ResolvedLanguage = "es"
): CalcResult | null {
  const query = raw.trim();
  if (!query) return null;

  const colorRes = tryColorConversion(query);
  if (colorRes) return colorRes;

  const baseRes = tryNumberBaseConversion(query, lang);
  if (baseRes) return baseRes;

  const pctRes = tryPercentagePhrase(query, lang);
  if (pctRes) return pctRes;

  const unitRes = tryUnitConversion(query, lang);
  if (unitRes) return unitRes;

  const mathVal = parseMathExpression(query);
  if (mathVal !== null) {
    return {
      expression: query,
      result: formatNumber(mathVal),
      subtitle:
        lang === "en"
          ? "Calculator · Press Enter to copy"
          : "Calculadora · Pulsa Enter para copiar",
    };
  }

  return null;
}
