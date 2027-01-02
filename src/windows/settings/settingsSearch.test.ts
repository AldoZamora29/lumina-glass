import { describe, expect, it } from "vitest";
import {
  buildSettingsSearchCatalog,
  normalizeSearchText,
  searchSettingsCatalog,
} from "./settingsSearch";

describe("Settings quick search", () => {
  it("normalizes accents and case for accent-insensitive search", () => {
    expect(normalizeSearchText("Óptica Música  Diseño")).toBe("optica musica diseno");
  });

  it("finds Spanish settings entries without diacritics", () => {
    const catalog = buildSettingsSearchCatalog("es");
    const blurHits = searchSettingsCatalog(catalog, "refraccion");
    expect(blurHits.some((h) => h.section === "optics" && h.groupId === "optics-shader")).toBe(true);

    const agyHits = searchSettingsCatalog(catalog, "antigravity");
    expect(agyHits.some((h) => h.section === "notch" && h.groupId === "notch-media")).toBe(true);

    const ecoHits = searchSettingsCatalog(catalog, "eco");
    expect(ecoHits.some((h) => h.section === "system" && h.groupId === "system-performance")).toBe(true);
  });

  it("finds English settings entries and respects empty queries & limits", () => {
    const catalog = buildSettingsSearchCatalog("en");
    expect(searchSettingsCatalog(catalog, "   ")).toEqual([]);
    const hits = searchSettingsCatalog(catalog, "lyrics");
    expect(hits.some((h) => h.section === "notch" && h.groupId === "notch-media")).toBe(true);
    const limited = searchSettingsCatalog(catalog, "dock", 2);
    expect(limited.length).toBeLessThanOrEqual(2);
  });
});
