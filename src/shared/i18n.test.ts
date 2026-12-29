import { describe, expect, it } from "vitest";
import { APPS_I18N } from "./i18n/apps";
import { createTranslator, getIntlLocale, interpolate, resolveLanguage } from "./i18n";
import { NOTCH_I18N } from "./i18n/notch";
import { ONBOARDING_I18N } from "./i18n/onboarding";
import { SETTINGS_I18N } from "./i18n/settings";

function assertDictionaryParity(name: string, dict: { es: Record<string, string>; en: Record<string, string> }) {
  const esKeys = Object.keys(dict.es).sort();
  const enKeys = Object.keys(dict.en).sort();
  expect(esKeys.length, `${name} should not be empty`).toBeGreaterThan(0);
  expect(enKeys, `${name} key parity mismatch`).toEqual(esKeys);
  for (const key of esKeys) {
    expect(dict.es[key].trim().length, `${name}.es.${key} must be non-empty`).toBeGreaterThan(0);
    expect(dict.en[key].trim().length, `${name}.en.${key} must be non-empty`).toBeGreaterThan(0);
  }
}

describe("i18n core helpers & dictionary parity", () => {
  it("resolves explicit and automatic languages accurately", () => {
    expect(resolveLanguage("es", "en-US")).toBe("es");
    expect(resolveLanguage("en", "es-MX")).toBe("en");
    expect(resolveLanguage("auto", "en-US")).toBe("en");
    expect(resolveLanguage("auto", "en-GB")).toBe("en");
    expect(resolveLanguage("auto", "es-MX")).toBe("es");
    expect(resolveLanguage("auto", "es-ES")).toBe("es");
    expect(resolveLanguage("auto", "fr-FR")).toBe("es");
    expect(resolveLanguage(undefined, "en")).toBe("en");
  });

  it("maps Intl locales and interpolates placeholders safely", () => {
    expect(getIntlLocale("es")).toBe("es-ES");
    expect(getIntlLocale("en")).toBe("en-US");
    expect(interpolate("Hello {name}, v{ver}", { name: "Lumina", ver: 2 })).toBe(
      "Hello Lumina, v2"
    );
    expect(interpolate("Missing {unknown} stays", { name: "x" })).toBe(
      "Missing {unknown} stays"
    );
    const t = createTranslator(
      { es: { hi: "Hola {n}" }, en: { hi: "Hi {n}" } },
      "en"
    );
    expect(t("hi", { n: "Aldo" })).toBe("Hi Aldo");
  });

  it("enforces strict ES/EN key parity across SETTINGS_I18N, NOTCH_I18N, APPS_I18N, and ONBOARDING_I18N", () => {
    assertDictionaryParity("SETTINGS_I18N", SETTINGS_I18N);
    assertDictionaryParity("NOTCH_I18N", NOTCH_I18N);
    assertDictionaryParity("APPS_I18N", APPS_I18N);
    assertDictionaryParity("ONBOARDING_I18N", ONBOARDING_I18N);
  });
});
