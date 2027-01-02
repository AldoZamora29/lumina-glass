import { invoke } from "@tauri-apps/api/core";
import {
  Check,
  Cloud,
  CloudFog,
  CloudLightning,
  CloudMoon,
  CloudRain,
  CloudSnow,
  CloudSun,
  Droplets,
  LocateFixed,
  MapPin,
  Moon,
  Pencil,
  RefreshCw,
  Sun,
  Thermometer,
  Wind,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  createTranslator,
  getIntlLocale,
  type ResolvedLanguage,
} from "../../shared/i18n";
import { NOTCH_I18N } from "../../shared/i18n/notch";

export interface WeatherHourlyItem {
  timeLabel: string;
  tempC: number;
  weatherCode: number;
  precipProb: number;
}

export interface WeatherDailyItem {
  date: string;
  weatherCode: number;
  tempMaxC: number;
  tempMinC: number;
  precipProbMax: number;
}

export interface WeatherCityOptionDto {
  name: string;
  region: string;
  country: string;
  lat: number;
  lon: number;
}

export interface WeatherStateDto {
  available: boolean;
  tempC: number;
  apparentTempC?: number;
  humidityPct?: number;
  windSpeedKmh?: number;
  weatherCode: number;
  isDay?: boolean;
  city: string;
  updatedAtUnix?: number;
  hourly?: WeatherHourlyItem[];
  daily?: WeatherDailyItem[];
  locationSource?: string;
  locationPermissionNeeded?: boolean;
}

export const EMPTY_WEATHER: WeatherStateDto = {
  available: false,
  tempC: 0,
  apparentTempC: 0,
  humidityPct: 0,
  windSpeedKmh: 0,
  weatherCode: 0,
  isDay: true,
  city: "",
  updatedAtUnix: 0,
  hourly: [],
  daily: [],
};

export function renderWeatherIcon(code: number, size = 14, isDay = true) {
  if (code === 0) {
    return isDay ? (
      <Sun size={size} color="#fbbf24" strokeWidth={2.2} />
    ) : (
      <Moon size={size} color="#cbd5e1" strokeWidth={2.1} />
    );
  }
  if (code === 1 || code === 2) {
    return isDay ? (
      <CloudSun size={size} color="#fde68a" strokeWidth={2.1} />
    ) : (
      <CloudMoon size={size} color="#cbd5e1" strokeWidth={2.1} />
    );
  }
  if (code === 45 || code === 48) {
    return <CloudFog size={size} color="rgba(255,255,255,0.75)" strokeWidth={2.1} />;
  }
  if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) {
    return <CloudRain size={size} color="#7dd3fc" strokeWidth={2.1} />;
  }
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) {
    return <CloudSnow size={size} color="#e0f2fe" strokeWidth={2.1} />;
  }
  if (code === 95 || code === 96 || code === 99) {
    return <CloudLightning size={size} color="#fcd34d" strokeWidth={2.1} />;
  }
  return <Cloud size={size} color="rgba(255,255,255,0.84)" strokeWidth={2.1} />;
}

function getWeatherIconAnimClass(code: number, isDay = true): string | undefined {
  if (code === 0) return isDay ? "weather-icon-sun" : undefined;
  if (code === 95 || code === 96 || code === 99) return "weather-icon-storm";
  return "weather-icon-cloud";
}

type NotchTranslator = ReturnType<typeof createTranslator<typeof NOTCH_I18N.es>>;

function getWeatherLabel(code: number, isDay: boolean, t: NotchTranslator): string {
  if (code === 0) return isDay ? t("weather.cond.clearDay") : t("weather.cond.clearNight");
  if (code === 1) return isDay ? t("weather.cond.mostlySunny") : t("weather.cond.mostlyClear");
  if (code === 2) return t("weather.cond.partlyCloudy");
  if (code === 3) return t("weather.cond.cloudy");
  if (code === 45 || code === 48) return t("weather.cond.fog");
  if (code >= 51 && code <= 57) return t("weather.cond.drizzle");
  if (code >= 61 && code <= 67) return t("weather.cond.rain");
  if (code >= 71 && code <= 77) return t("weather.cond.snow");
  if (code >= 80 && code <= 82) return t("weather.cond.showers");
  if (code === 85 || code === 86) return t("weather.cond.heavySnow");
  if (code >= 95) return t("weather.cond.thunderstorm");
  return t("weather.cond.variable");
}

function formatDayLabel(
  isoDate: string,
  idx: number,
  lang: ResolvedLanguage,
  t: NotchTranslator
): string {
  if (idx === 0) return t("weather.today");
  const parsed = new Date(`${isoDate}T12:00:00`);
  if (Number.isNaN(parsed.getTime())) return isoDate.slice(5);
  return parsed
    .toLocaleDateString(getIntlLocale(lang), { weekday: "short" })
    .replace(".", "")
    .replace(/^./, (c) => c.toUpperCase());
}

interface NotchWeatherTabProps {
  lang?: ResolvedLanguage;
  weather: WeatherStateDto;
  onWeatherChange: (next: WeatherStateDto) => void;
  onEditingChange?: (editing: boolean) => void;
  onRequestKeyboardFocus?: (active: boolean) => Promise<void>;
}

export function NotchWeatherTab({
  lang = "es",
  weather,
  onWeatherChange,
  onEditingChange,
  onRequestKeyboardFocus,
}: NotchWeatherTabProps) {
  const t = useMemo(() => createTranslator(NOTCH_I18N, lang), [lang]);
  const [editingCity, setEditingCity] = useState(false);
  const [cityQuery, setCityQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [locating, setLocating] = useState(false);
  const [refreshDone, setRefreshDone] = useState(false);
  const [refreshDoneLabel, setRefreshDoneLabel] = useState<string | null>(null);
  const [refreshPulseSeq, setRefreshPulseSeq] = useState(0);
  const [savingCity, setSavingCity] = useState(false);
  const [cityOptions, setCityOptions] = useState<WeatherCityOptionDto[]>([]);
  const [activeOptionIdx, setActiveOptionIdx] = useState(-1);
  const [cityError, setCityError] = useState<string | null>(null);
  const [cityBtnHover, setCityBtnHover] = useState(false);
  const [hoveredHour, setHoveredHour] = useState<number | null>(null);
  const [hoveredDay, setHoveredDay] = useState<number | null>(null);
  const [showLocPermHint, setShowLocPermHint] = useState(false);
  const [cityAnimSeq, setCityAnimSeq] = useState(0);
  const prevCityRef = useRef<string>(weather.city || "");

  useEffect(() => {
    const nextCity = (weather.city || "").trim();
    if (prevCityRef.current && nextCity && prevCityRef.current !== nextCity) {
      setCityAnimSeq((n) => n + 1);
    }
    prevCityRef.current = nextCity;
  }, [weather.city]);

  const mountedRef = useRef(true);
  const refreshDoneTimerRef = useRef<number | null>(null);
  const errorTimerRef = useRef<number | null>(null);
  const awaitingLocationGrantRef = useRef(false);
  const didSelectOnOpenRef = useRef(false);
  const cityInputRef = useRef<HTMLInputElement | null>(null);
  const onEditingChangeRef = useRef(onEditingChange);
  onEditingChangeRef.current = onEditingChange;
  const onRequestKeyboardFocusRef = useRef(onRequestKeyboardFocus);
  onRequestKeyboardFocusRef.current = onRequestKeyboardFocus;

  useEffect(() => {
    if (!editingCity) return undefined;
    let cancelled = false;
    onEditingChangeRef.current?.(true);
    const req = onRequestKeyboardFocusRef.current
      ? onRequestKeyboardFocusRef.current(true)
      : Promise.resolve();
    void req
      .then(() => {
        if (cancelled || !mountedRef.current) return;
        window.requestAnimationFrame(() => {
          if (cancelled || !mountedRef.current) return;
          const el = cityInputRef.current;
          if (!el) return;
          el.focus();
          if (!didSelectOnOpenRef.current) {
            didSelectOnOpenRef.current = true;
            el.select();
          }
        });
      })
      .catch(() => {});

    const handleWinFocus = () => {
      if (cancelled || !mountedRef.current) return;
      const el = cityInputRef.current;
      if (el && document.activeElement !== el) {
        el.focus();
      }
    };
    window.addEventListener("focus", handleWinFocus);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", handleWinFocus);
      onEditingChangeRef.current?.(false);
      void onRequestKeyboardFocusRef.current?.(false).catch(() => {});
    };
  }, [editingCity]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (refreshDoneTimerRef.current !== null) {
        window.clearTimeout(refreshDoneTimerRef.current);
        refreshDoneTimerRef.current = null;
      }
      if (errorTimerRef.current !== null) {
        window.clearTimeout(errorTimerRef.current);
        errorTimerRef.current = null;
      }
    };
  }, []);

  const showTempError = (msg: string) => {
    if (!mountedRef.current) return;
    if (errorTimerRef.current !== null) {
      window.clearTimeout(errorTimerRef.current);
      errorTimerRef.current = null;
    }
    setCityError(msg);
    errorTimerRef.current = window.setTimeout(() => {
      errorTimerRef.current = null;
      if (mountedRef.current) {
        setCityError(null);
      }
    }, 3500);
  };

  const handleRefresh = async () => {
    if (refreshing) return;
    if (refreshDoneTimerRef.current !== null) {
      window.clearTimeout(refreshDoneTimerRef.current);
      refreshDoneTimerRef.current = null;
    }
    if (errorTimerRef.current !== null) {
      window.clearTimeout(errorTimerRef.current);
      errorTimerRef.current = null;
    }
    setRefreshing(true);
    setRefreshDone(false);
    setCityError(null);
    const minSpin = new Promise<void>((resolve) => {
      window.setTimeout(resolve, 550);
    });
    try {
      const [result] = await Promise.allSettled([
        invoke<WeatherStateDto>("refresh_weather"),
        minSpin,
      ]);
      if (!mountedRef.current) return;
      if (result.status === "fulfilled" && result.value && result.value.available) {
        onWeatherChange(result.value);
        setShowLocPermHint(Boolean(result.value.locationPermissionNeeded));
        setRefreshPulseSeq((n) => n + 1);
        setRefreshDoneLabel(t("weather.updated"));
        setRefreshDone(true);
        refreshDoneTimerRef.current = window.setTimeout(() => {
          refreshDoneTimerRef.current = null;
          if (mountedRef.current) {
            setRefreshDone(false);
            setRefreshDoneLabel(null);
          }
        }, 1400);
      } else if (result.status === "rejected") {
        const err = result.reason;
        const msg =
          typeof err === "string"
            ? err
            : err instanceof Error
            ? err.message
            : t("weather.refreshError");
        showTempError(msg || t("weather.refreshError"));
      } else {
        showTempError(t("weather.refreshError"));
      }
    } finally {
      if (mountedRef.current) {
        setRefreshing(false);
      }
    }
  };

  const handleDetectLocation = async () => {
    if (locating || refreshing) return;
    if (refreshDoneTimerRef.current !== null) {
      window.clearTimeout(refreshDoneTimerRef.current);
      refreshDoneTimerRef.current = null;
    }
    if (errorTimerRef.current !== null) {
      window.clearTimeout(errorTimerRef.current);
      errorTimerRef.current = null;
    }
    setLocating(true);
    setRefreshDone(false);
    setCityError(null);
    const minSpin = new Promise<void>((resolve) => {
      window.setTimeout(resolve, 450);
    });
    try {
      const [result] = await Promise.allSettled([
        invoke<WeatherStateDto>("detect_weather_location"),
        minSpin,
      ]);
      if (!mountedRef.current) return;
      if (result.status === "fulfilled" && result.value && result.value.available) {
        onWeatherChange(result.value);
        setEditingCity(false);
        setCityQuery("");
        setCityOptions([]);
        setRefreshPulseSeq((n) => n + 1);
        const needPerm = Boolean(result.value.locationPermissionNeeded);
        setShowLocPermHint(needPerm);
        setRefreshDoneLabel(
          needPerm ? t("weather.approxIpHint") : t("weather.locationUpdated")
        );
        setRefreshDone(true);
        refreshDoneTimerRef.current = window.setTimeout(() => {
          refreshDoneTimerRef.current = null;
          if (mountedRef.current) {
            setRefreshDone(false);
            setRefreshDoneLabel(null);
          }
        }, 2000);
      } else if (result.status === "rejected") {
        const err = result.reason;
        const msg =
          typeof err === "string"
            ? err
            : err instanceof Error
            ? err.message
            : t("weather.detectLocationError");
        showTempError(msg || t("weather.detectLocationError"));
      } else {
        showTempError(t("weather.detectLocationError"));
      }
    } finally {
      if (mountedRef.current) {
        setLocating(false);
      }
    }
  };

  useEffect(() => {
    if (!editingCity) {
      setCityOptions([]);
      setActiveOptionIdx(-1);
      return;
    }
    const q = cityQuery.trim();
    if (q.length < 2) {
      setCityOptions([]);
      setActiveOptionIdx(-1);
      return;
    }
    let cancelled = false;
    const tid = window.setTimeout(() => {
      void invoke<WeatherCityOptionDto[]>("search_weather_cities", { query: q })
        .then((opts) => {
          if (!cancelled && mountedRef.current && Array.isArray(opts)) {
            setCityOptions(opts.slice(0, 4));
            setActiveOptionIdx(-1);
          }
        })
        .catch(() => {
          if (!cancelled && mountedRef.current) {
            setCityOptions([]);
            setActiveOptionIdx(-1);
          }
        });
    }, 260);
    return () => {
      cancelled = true;
      window.clearTimeout(tid);
    };
  }, [editingCity, cityQuery]);

  const handleSelectCityOption = async (opt: WeatherCityOptionDto) => {
    if (savingCity) return;
    setSavingCity(true);
    setCityError(null);
    setCityOptions([]);
    setActiveOptionIdx(-1);
    try {
      const updated = await invoke<WeatherStateDto>("set_weather_coordinates", {
        lat: opt.lat,
        lon: opt.lon,
        city: opt.name,
      });
      if (!mountedRef.current) return;
      if (updated) onWeatherChange(updated);
      setShowLocPermHint(false);
      setEditingCity(false);
      setCityQuery("");
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = typeof err === "string" ? err : err instanceof Error ? err.message : null;
      setCityError(msg || t("weather.cityNotFound"));
    } finally {
      if (mountedRef.current) {
        setSavingCity(false);
      }
    }
  };

  const handleSaveCity = async () => {
    if (savingCity) return;
    const q = cityQuery.trim();
    if (!q) return;
    setSavingCity(true);
    setCityError(null);
    try {
      const updated = await invoke<WeatherStateDto>("set_weather_city", { query: q });
      if (!mountedRef.current) return;
      if (updated) onWeatherChange(updated);
      setShowLocPermHint(false);
      setCityOptions([]);
      setActiveOptionIdx(-1);
      setEditingCity(false);
      setCityQuery("");
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = typeof err === "string" ? err : err instanceof Error ? err.message : null;
      setCityError(msg || t("weather.cityNotFound"));
    } finally {
      if (mountedRef.current) {
        setSavingCity(false);
      }
    }
  };

  const mountedHandleDetectRef = useRef(handleDetectLocation);
  mountedHandleDetectRef.current = handleDetectLocation;

  useEffect(() => {
    const onFocus = () => {
      if (!awaitingLocationGrantRef.current) return;
      awaitingLocationGrantRef.current = false;
      void mountedHandleDetectRef.current();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  const isDay = weather.isDay !== false;
  const hourly = (weather.hourly ?? []).slice(0, 6);
  const daily = (weather.daily ?? []).slice(0, 5);

  const weekMin = daily.length > 0 ? Math.min(...daily.map((d) => d.tempMinC)) : 0;
  const weekMax = daily.length > 0 ? Math.max(...daily.map((d) => d.tempMaxC)) : 1;
  const weekSpan = Math.max(1, weekMax - weekMin);

  if (!weather.available) {
    return (
      <div
        className="glass-tile"
        style={{
          flex: 1,
          height: 221,
          padding: 16,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 10,
          textAlign: "center",
        }}
      >
        <Cloud size={32} opacity={0.55} />
        <div style={{ fontSize: 13, fontWeight: 650 }}>{t("weather.noData")}</div>
        <form
          data-notch-managed-edit="true"
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              e.currentTarget.querySelector("input")?.blur();
              setCityError(null);
            }
          }}
          onSubmit={(e) => {
            e.preventDefault();
            void handleSaveCity();
          }}
          style={{ display: "flex", gap: 6, width: "100%", maxWidth: 260 }}
        >
          <input
            type="text"
            value={cityQuery}
            placeholder={t("weather.searchPlaceholder")}
            onChange={(e) => setCityQuery(e.target.value)}
            onPointerDown={(e) => {
              e.stopPropagation();
              const el = e.currentTarget;
              onEditingChangeRef.current?.(true);
              const req = onRequestKeyboardFocusRef.current
                ? onRequestKeyboardFocusRef.current(true)
                : Promise.resolve();
              void req
                .then(() => {
                  if (mountedRef.current) el.focus();
                })
                .catch(() => {});
            }}
            onFocus={() => {
              onEditingChangeRef.current?.(true);
              void onRequestKeyboardFocusRef.current?.(true).catch(() => {});
            }}
            onBlur={() => {
              onEditingChangeRef.current?.(false);
              void onRequestKeyboardFocusRef.current?.(false).catch(() => {});
            }}
            style={{
              flex: 1,
              height: 28,
              borderRadius: 9,
              border: "1px solid rgba(255,255,255,0.18)",
              background: "rgba(0,0,0,0.28)",
              color: "#ffffff",
              fontSize: 11.5,
              padding: "0 10px",
              outline: "none",
              userSelect: "text",
            }}
          />
          <button
            type="submit"
            disabled={!cityQuery.trim() || savingCity}
            onMouseDown={(e) => e.preventDefault()}
            className="shelf-seg-btn active"
            style={{
              background: "var(--accent)",
              borderColor: "var(--accent-border)",
              color: "#fff",
            }}
          >
            {savingCity ? "..." : t("weather.search")}
          </button>
          <button
            type="button"
            className="cal-nav-btn"
            style={{
              width: 28,
              height: 28,
              background: locating ? "var(--accent-soft)" : undefined,
              color: locating ? "var(--accent)" : undefined,
              transition: "background 160ms ease, color 160ms ease",
            }}
            disabled={locating || refreshing}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void handleDetectLocation()}
            title={t("weather.detectLocationTooltip")}
            aria-label={t("weather.detectLocationTooltip")}
          >
            <LocateFixed size={12} className={locating ? "spin-anim" : undefined} />
          </button>
          <button
            type="button"
            className="cal-nav-btn"
            style={{
              width: 28,
              height: 28,
              background: refreshing
                ? "var(--accent-soft)"
                : refreshDone
                ? "rgba(52, 211, 153, 0.16)"
                : undefined,
              color: refreshing
                ? "var(--accent)"
                : refreshDone
                ? "#34d399"
                : undefined,
              transition: "background 160ms ease, color 160ms ease",
            }}
            disabled={refreshing || locating}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void handleRefresh()}
            title={t("weather.retry")}
            aria-label={t("weather.retry")}
          >
            {refreshDone && !refreshing ? (
              <Check size={12} color="#34d399" className="weather-check-pop" />
            ) : (
              <RefreshCw size={12} className={refreshing ? "spin-anim" : undefined} />
            )}
          </button>
        </form>
        {cityError && (
          <span style={{ fontSize: 10.5, color: "#fca5a5" }}>{cityError}</span>
        )}
      </div>
    );
  }

  return (
    <div
      style={{
        flex: 1,
        height: 221,
        minHeight: 0,
        display: "grid",
        gridTemplateColumns: "194px 1fr",
        gap: 8,
      }}
    >
      {/* Left: Hero current weather + editable city + chips */}
      <div
        className="glass-tile"
        style={{
          padding: "10px 11px",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          minWidth: 0,
          overflow: "visible",
          position: "relative",
          zIndex: editingCity ? 8 : 1,
        }}
      >
        {/* City bar + refresh */}
        <div
          style={{
            position: "relative",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 4,
            minHeight: 24,
            zIndex: 4,
          }}
        >
          {editingCity ? (
            <form
              className="weather-city-input-enter"
              data-notch-managed-edit="true"
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setCityOptions([]);
                  setActiveOptionIdx(-1);
                  setEditingCity(false);
                  setCityError(null);
                }
              }}
              onSubmit={(e) => {
                e.preventDefault();
                void handleSaveCity();
              }}
              style={{ position: "relative", display: "flex", alignItems: "center", gap: 4, width: "100%" }}
            >
              <input
                ref={cityInputRef}
                type="text"
                role="combobox"
                aria-expanded={cityOptions.length > 0}
                aria-activedescendant={
                  activeOptionIdx >= 0 && cityOptions[activeOptionIdx]
                    ? `weather-city-opt-${activeOptionIdx}`
                    : undefined
                }
                value={cityQuery}
                placeholder={t("weather.cityPlaceholder")}
                onChange={(e) => setCityQuery(e.target.value)}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  onEditingChangeRef.current?.(true);
                  void onRequestKeyboardFocusRef.current?.(true).catch(() => {});
                }}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown" && cityOptions.length > 0) {
                    e.preventDefault();
                    setActiveOptionIdx((prev) => (prev + 1) % cityOptions.length);
                  } else if (e.key === "ArrowUp" && cityOptions.length > 0) {
                    e.preventDefault();
                    setActiveOptionIdx((prev) =>
                      prev <= 0 ? cityOptions.length - 1 : prev - 1
                    );
                  } else if (
                    e.key === "Enter" &&
                    activeOptionIdx >= 0 &&
                    cityOptions[activeOptionIdx]
                  ) {
                    e.preventDefault();
                    void handleSelectCityOption(cityOptions[activeOptionIdx]);
                  }
                }}
                style={{
                  flex: 1,
                  minWidth: 0,
                  height: 22,
                  borderRadius: 7,
                  border: "1px solid var(--accent-border)",
                  background: "rgba(0,0,0,0.34)",
                  color: "#fff",
                  fontSize: 10.5,
                  padding: "0 6px",
                  outline: "none",
                  userSelect: "text",
                }}
              />
              {cityOptions.length > 0 && (
                <div
                  role="listbox"
                  style={{
                    position: "absolute",
                    top: 26,
                    left: 0,
                    right: 0,
                    borderRadius: 10,
                    background: "rgba(18, 22, 32, 0.96)",
                    border: "1px solid rgba(255,255,255,0.16)",
                    boxShadow: "0 12px 28px rgba(0,0,0,0.55)",
                    padding: 3,
                    display: "flex",
                    flexDirection: "column",
                    gap: 2,
                    zIndex: 20,
                  }}
                >
                  {cityOptions.map((opt, idx) => {
                    const isActive = idx === activeOptionIdx;
                    const sub = [
                      opt.region.replace(/^Estado de /i, ""),
                      opt.country,
                    ]
                      .filter(Boolean)
                      .join(", ");
                    return (
                      <button
                        id={`weather-city-opt-${idx}`}
                        role="option"
                        aria-selected={isActive}
                        key={`${opt.name}-${opt.lat}-${opt.lon}-${idx}`}
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => void handleSelectCityOption(opt)}
                        style={{
                          appearance: "none",
                          border: "none",
                          background: isActive ? "rgba(255,255,255,0.14)" : "transparent",
                          color: "#fff",
                          textAlign: "left",
                          borderRadius: 7,
                          padding: "4px 6px",
                          cursor: "pointer",
                          display: "flex",
                          flexDirection: "column",
                          gap: 1,
                          fontFamily: "inherit",
                        }}
                        onMouseEnter={() => setActiveOptionIdx(idx)}
                        onMouseLeave={() => setActiveOptionIdx((prev) => (prev === idx ? -1 : prev))}
                      >
                        <span style={{ fontSize: 10.5, fontWeight: 660, lineHeight: 1.15 }}>
                          {opt.name}
                        </span>
                        {sub && (
                          <span
                            style={{
                              fontSize: 8.8,
                              color: "rgba(255,255,255,0.62)",
                              whiteSpace: "nowrap",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                            }}
                          >
                            {sub}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
              <button
                type="submit"
                disabled={savingCity || !cityQuery.trim()}
                onMouseDown={(e) => e.preventDefault()}
                className="shelf-icon-btn"
                title={t("weather.saveCity")}
                style={{ width: 20, height: 20, color: "#6ee7b7" }}
              >
                <Check size={12} />
              </button>
              <button
                type="button"
                className="shelf-icon-btn"
                title={t("weather.cancel")}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setCityOptions([]);
                  setActiveOptionIdx(-1);
                  setEditingCity(false);
                  setCityError(null);
                }}
                style={{ width: 20, height: 20 }}
              >
                <X size={12} />
              </button>
            </form>
          ) : (
            <>
              <button
                type="button"
                onMouseEnter={() => setCityBtnHover(true)}
                onMouseLeave={() => setCityBtnHover(false)}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  setCityBtnHover(false);
                  onEditingChangeRef.current?.(true);
                  didSelectOnOpenRef.current = false;
                  setCityQuery(weather.city || "");
                  setActiveOptionIdx(-1);
                  setEditingCity(true);
                  setCityError(null);
                }}
                title={t("weather.changeCity")}
                style={{
                  border: "none",
                  background: cityBtnHover ? "rgba(255,255,255,0.1)" : "transparent",
                  color: cityBtnHover ? "#ffffff" : "rgba(255,255,255,0.9)",
                  fontFamily: "inherit",
                  fontSize: 11,
                  fontWeight: 650,
                  padding: "2px 6px",
                  marginLeft: -4,
                  borderRadius: 7,
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                  cursor: "pointer",
                  minWidth: 0,
                  maxWidth: "100%",
                  overflow: "hidden",
                  transition: "background 150ms ease, color 150ms ease, transform 150ms ease",
                }}
              >
                <MapPin size={11} color="var(--accent)" style={{ flexShrink: 0 }} />
                <span
                  style={{
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  {weather.city || t("weather.locationFallback")}
                </span>
                <Pencil size={9.5} opacity={0.55} style={{ flexShrink: 0 }} />
              </button>

              <div style={{ display: "flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
                <button
                  type="button"
                  className="shelf-icon-btn"
                  onClick={() => void handleDetectLocation()}
                  disabled={locating || refreshing}
                  title={locating ? t("weather.detectingLocation") : t("weather.detectLocationTooltip")}
                  aria-label={t("weather.detectLocationTooltip")}
                  style={{
                    width: 21,
                    height: 21,
                    flexShrink: 0,
                    background: locating ? "var(--accent-soft)" : undefined,
                    color: locating ? "var(--accent)" : undefined,
                    transition: "background 160ms ease, color 160ms ease",
                  }}
                >
                  <LocateFixed size={11} className={locating ? "spin-anim" : undefined} />
                </button>
                <button
                  type="button"
                  className="shelf-icon-btn"
                  onClick={() => void handleRefresh()}
                  disabled={refreshing || locating}
                  title={refreshDone ? t("weather.updatedTooltip") : t("weather.refreshTooltip")}
                  aria-label={t("weather.refreshTooltip")}
                  style={{
                    width: 21,
                    height: 21,
                    flexShrink: 0,
                    background: refreshing
                      ? "var(--accent-soft)"
                      : refreshDone
                      ? "rgba(52, 211, 153, 0.16)"
                      : undefined,
                    color: refreshing
                      ? "var(--accent)"
                      : refreshDone
                      ? "#34d399"
                      : undefined,
                    transition: "background 160ms ease, color 160ms ease",
                  }}
                >
                  {refreshDone && !refreshing ? (
                    <Check size={11.5} color="#34d399" className="weather-check-pop" />
                  ) : (
                    <RefreshCw size={11} className={refreshing ? "spin-anim" : undefined} />
                  )}
                </button>
              </div>
            </>
          )}
        </div>

        {cityError && (
          <div style={{ fontSize: 9.5, color: "#fca5a5", marginTop: -2 }}>{cityError}</div>
        )}

        {!cityError && !editingCity && (showLocPermHint || weather.locationPermissionNeeded) && weather.locationSource === "ip" && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 4,
              padding: "2px 6px",
              borderRadius: 7,
              background: "rgba(251, 191, 36, 0.14)",
              border: "1px solid rgba(251, 191, 36, 0.28)",
              fontSize: 8.6,
              color: "#fde68a",
            }}
          >
            <span
              title={t("weather.enableWindowsLocationHint")}
              style={{
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
                minWidth: 0,
              }}
            >
              {t("weather.approxIpHint")}
            </span>
            <button
              type="button"
              onClick={() => {
                awaitingLocationGrantRef.current = true;
                void invoke("open_system_uri", { uri: "ms-settings:privacy-location" }).catch(() => {
                  awaitingLocationGrantRef.current = false;
                  showTempError(t("weather.detectLocationError"));
                });
              }}
              style={{
                appearance: "none",
                border: "none",
                background: "rgba(251, 191, 36, 0.24)",
                color: "#fff",
                fontSize: 8.5,
                fontWeight: 700,
                padding: "1.5px 6px",
                borderRadius: 999,
                cursor: "pointer",
                flexShrink: 0,
                fontFamily: "inherit",
              }}
            >
              {t("weather.enableWindowsLocationBtn")}
            </button>
          </div>
        )}

        {/* Hero Temp + Icon */}
        <div
          key={`hero-${refreshPulseSeq}`}
          className={refreshPulseSeq > 0 ? "weather-data-pulse" : undefined}
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 6,
            padding: "4px 2px",
            opacity: refreshing ? 0.68 : 1,
            transition: "opacity 180ms ease",
          }}
        >
          <div style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
            <span
              className="tabular-nums"
              style={{
                fontSize: 38,
                fontWeight: 700,
                lineHeight: 0.96,
                letterSpacing: "-0.04em",
              }}
            >
              {Math.round(weather.tempC)}°
            </span>
            <span
              style={{
                fontSize: 10.5,
                color: refreshDone ? "#6ee7b7" : "var(--text-secondary)",
                fontWeight: 550,
                marginTop: 5,
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
                transition: "color 180ms ease",
              }}
            >
              {locating
                ? t("weather.detectingLocation")
                : refreshDone
                ? refreshDoneLabel || t("weather.updated")
                : getWeatherLabel(weather.weatherCode, isDay, t)}
            </span>
          </div>
          <div
            style={{
              width: 58,
              height: 58,
              borderRadius: 18,
              background: isDay
                ? "radial-gradient(circle at 30% 30%, rgba(251,191,36,0.22), rgba(255,255,255,0.03))"
                : "radial-gradient(circle at 30% 30%, rgba(148,163,184,0.22), rgba(255,255,255,0.03))",
              border: "1px solid rgba(255,255,255,0.1)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            <span
              className={getWeatherIconAnimClass(weather.weatherCode, isDay)}
              style={{ display: "inline-flex", alignItems: "center", justifyContent: "center" }}
            >
              {renderWeatherIcon(weather.weatherCode, 34, isDay)}
            </span>
          </div>
        </div>

        {/* Bottom 3 metric chips */}
        <div
          key={`chips-${refreshPulseSeq}`}
          className={`tabular-nums${refreshPulseSeq > 0 ? " weather-data-pulse" : ""}`}
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(3, 1fr)",
            gap: 4,
            opacity: refreshing ? 0.68 : 1,
            transition: "opacity 180ms ease",
          }}
        >
          <div
            style={{
              borderRadius: 10,
              background: "rgba(255,255,255,0.06)",
              border: "1px solid rgba(255,255,255,0.08)",
              padding: "5px 4px",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: 1,
            }}
            title={t("weather.feelsLikeTooltip")}
          >
            <Thermometer size={11} color="#fbbf24" />
            <span style={{ fontSize: 10.5, fontWeight: 700 }}>
              {Math.round(weather.apparentTempC ?? weather.tempC)}°
            </span>
            <span style={{ fontSize: 8.5, color: "var(--text-secondary)" }}>{t("weather.feelsLikeShort")}</span>
          </div>

          <div
            style={{
              borderRadius: 10,
              background: "rgba(255,255,255,0.06)",
              border: "1px solid rgba(255,255,255,0.08)",
              padding: "5px 4px",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: 1,
            }}
            title={t("weather.humidityTooltip")}
          >
            <Droplets size={11} color="#7dd3fc" />
            <span style={{ fontSize: 10.5, fontWeight: 700 }}>
              {Math.round(weather.humidityPct ?? 0)}%
            </span>
            <span style={{ fontSize: 8.5, color: "var(--text-secondary)" }}>{t("weather.humidityShort")}</span>
          </div>

          <div
            style={{
              borderRadius: 10,
              background: "rgba(255,255,255,0.06)",
              border: "1px solid rgba(255,255,255,0.08)",
              padding: "5px 4px",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: 1,
            }}
            title={t("weather.windTooltip")}
          >
            <Wind size={11} color="#a7f3d0" />
            <span style={{ fontSize: 10.5, fontWeight: 700 }}>
              {Math.round(weather.windSpeedKmh ?? 0)}
            </span>
            <span style={{ fontSize: 8.5, color: "var(--text-secondary)" }}>km/h</span>
          </div>
        </div>
      </div>

      {/* Right: Hourly strip + 5-day forecast */}
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 7,
          minWidth: 0,
          minHeight: 0,
        }}
      >
        {/* Hourly Forecast Strip */}
        <div
          key={`hourly-${cityAnimSeq}`}
          className={`glass-tile weather-liquid-sheen${cityAnimSeq > 0 ? " weather-city-cascade" : ""}`}
          style={{
            height: 76,
            flexShrink: 0,
            padding: "7px 8px",
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
          }}
        >
          <span
            style={{
              fontSize: 9.5,
              fontWeight: 700,
              letterSpacing: "0.06em",
              textTransform: "uppercase",
              color: "rgba(255,255,255,0.52)",
              paddingLeft: 2,
            }}
          >
            {t("weather.hourlyTitle")}
          </span>

          {hourly.length > 0 ? (
            <div
              className="tabular-nums"
              style={{
                display: "grid",
                gridTemplateColumns: `repeat(${hourly.length}, minmax(0, 1fr))`,
                gap: 4,
              }}
            >
              {hourly.map((h, i) => (
                <div
                  key={`${h.timeLabel}-${i}`}
                  className="weather-item-enter"
                  onMouseEnter={() => setHoveredHour(i)}
                  onMouseLeave={() => setHoveredHour(null)}
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    gap: 2,
                    borderRadius: 8,
                    padding: "2px 1px",
                    background: hoveredHour === i ? "rgba(255,255,255,0.08)" : "transparent",
                    transform: hoveredHour === i ? "translateY(-1px)" : "translateY(0)",
                    transition: "background 140ms ease, transform 140ms ease",
                    animationDelay: `${i * 22}ms`,
                  }}
                >
                  <span style={{ fontSize: 9, color: "var(--text-secondary)" }}>
                    {h.timeLabel}
                  </span>
                  {renderWeatherIcon(h.weatherCode, 13, true)}
                  <span style={{ fontSize: 10.5, fontWeight: 650 }}>
                    {Math.round(h.tempC)}°
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <div style={{ fontSize: 10.5, color: "var(--text-secondary)", paddingLeft: 2 }}>
              {t("weather.noHourly")}
            </div>
          )}
        </div>

        {/* 5-Day Forecast */}
        <div
          key={`daily-${cityAnimSeq}`}
          className={`glass-tile weather-liquid-sheen${cityAnimSeq > 0 ? " weather-city-cascade" : ""}`}
          style={{
            flex: 1,
            minHeight: 0,
            padding: "7px 10px",
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
            animationDelay: cityAnimSeq > 0 ? "55ms" : undefined,
          }}
        >
          <span
            style={{
              fontSize: 9.5,
              fontWeight: 700,
              letterSpacing: "0.06em",
              textTransform: "uppercase",
              color: "rgba(255,255,255,0.52)",
            }}
          >
            {t("weather.dailyTitle")}
          </span>

          {daily.length > 0 ? (
            <div
              className="tabular-nums"
              style={{
                flex: 1,
                display: "flex",
                flexDirection: "column",
                justifyContent: "space-around",
                gap: 2,
                paddingTop: 2,
              }}
            >
              {daily.map((d, idx) => {
                const startPct = Math.max(
                  0,
                  Math.min(100, ((d.tempMinC - weekMin) / weekSpan) * 100)
                );
                const endPct = Math.max(
                  startPct + 8,
                  Math.min(100, ((d.tempMaxC - weekMin) / weekSpan) * 100)
                );
                return (
                  <div
                    key={d.date}
                    className="weather-item-enter"
                    onMouseEnter={() => setHoveredDay(idx)}
                    onMouseLeave={() => setHoveredDay(null)}
                    style={{
                      display: "grid",
                      gridTemplateColumns: "34px 20px 26px 24px 1fr 24px",
                      alignItems: "center",
                      gap: 5,
                      fontSize: 10.5,
                      borderRadius: 6,
                      padding: "1px 4px",
                      margin: "0 -4px",
                      background: hoveredDay === idx ? "rgba(255,255,255,0.065)" : "transparent",
                      transition: "background 140ms ease",
                      animationDelay: `${idx * 22}ms`,
                    }}
                  >
                    <span
                      style={{
                        fontWeight: idx === 0 ? 700 : 550,
                        color: idx === 0 ? "#ffffff" : "rgba(255,255,255,0.82)",
                      }}
                    >
                      {formatDayLabel(d.date, idx, lang, t)}
                    </span>
                    <span style={{ display: "inline-flex", justifyContent: "center" }}>
                      {renderWeatherIcon(d.weatherCode, 12.5, true)}
                    </span>
                    <span
                      style={{
                        fontSize: 9,
                        color: d.precipProbMax >= 15 ? "#7dd3fc" : "transparent",
                        textAlign: "right",
                        fontWeight: 600,
                      }}
                    >
                      {d.precipProbMax >= 15 ? `${Math.round(d.precipProbMax)}%` : "0%"}
                    </span>
                    <span
                      style={{
                        color: "var(--text-secondary)",
                        textAlign: "right",
                        fontSize: 10,
                      }}
                    >
                      {Math.round(d.tempMinC)}°
                    </span>
                    <div
                      style={{
                        position: "relative",
                        height: 4,
                        borderRadius: 999,
                        background: "rgba(255,255,255,0.12)",
                        overflow: "hidden",
                      }}
                    >
                      <div
                        className="weather-range-bar-fill"
                        style={{
                          position: "absolute",
                          top: 0,
                          bottom: 0,
                          left: `${startPct}%`,
                          width: `${Math.max(8, endPct - startPct)}%`,
                          borderRadius: 999,
                          background: "linear-gradient(90deg, #38bdf8 0%, #fbbf24 100%)",
                        }}
                      />
                    </div>
                    <span style={{ fontWeight: 650, textAlign: "right", fontSize: 10 }}>
                      {Math.round(d.tempMaxC)}°
                    </span>
                  </div>
                );
              })}
            </div>
          ) : (
            <div style={{ fontSize: 10.5, color: "var(--text-secondary)" }}>
              {t("weather.noDaily")}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
