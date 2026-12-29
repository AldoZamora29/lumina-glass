import { useMemo } from "react";
import type { AppLanguage } from "../settings";

export type { AppLanguage };
export type ResolvedLanguage = "es" | "en";

export function resolveLanguage(
  pref?: string | null,
  navLang?: string
): ResolvedLanguage {
  if (pref === "en") return "en";
  if (pref === "es") return "es";
  const raw =
    navLang ??
    (typeof navigator !== "undefined" && typeof navigator.language === "string"
      ? navigator.language
      : "es");
  return raw.toLowerCase().startsWith("en") ? "en" : "es";
}

export function getIntlLocale(lang: ResolvedLanguage): string {
  return lang === "en" ? "en-US" : "es-ES";
}

export function interpolate(
  template: string,
  vars?: Record<string, string | number>
): string {
  if (!vars) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : match
  );
}

export function createTranslator<T extends Record<string, string>>(
  dict: { es: T; en: T },
  lang: ResolvedLanguage
): (key: keyof T, vars?: Record<string, string | number>) => string {
  const table = dict[lang] ?? dict.es;
  return (key, vars) => {
    const template = table[key] ?? dict.es[key] ?? String(key);
    return interpolate(template, vars);
  };
}

export function useResolvedLanguage(pref?: string | null): ResolvedLanguage {
  return useMemo(() => resolveLanguage(pref), [pref]);
}

export function pickLang<V>(lang: ResolvedLanguage, es: V, en: V): V {
  return lang === "en" ? en : es;
}
