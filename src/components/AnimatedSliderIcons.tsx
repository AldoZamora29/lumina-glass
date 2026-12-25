import { useEffect, useRef, useState, type JSX } from "react";

export interface AnimatedSunIconProps {
  value: number;
  active?: boolean;
  size?: number;
}

export function AnimatedSunIcon({
  value,
  active = false,
  size = 16,
}: AnimatedSunIconProps): JSX.Element {
  const clamped = Math.max(0, Math.min(100, value));
  const ratio = clamped / 100;
  const rotation = clamped * 1.8;
  const rayScale = 0.86 + ratio * 0.22;
  const coreScale = 0.9 + ratio * 0.14;
  const rayOpacity = 0.52 + ratio * 0.48;
  const glowAlpha = (ratio * 0.55).toFixed(2);
  const glowRadius = (2 + ratio * 5).toFixed(1);

  return (
    <svg
      className="slider-icon-sun"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.1"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{
        transform: active ? "scale(1.12)" : "scale(1)",
        filter: active
          ? `drop-shadow(0 0 ${glowRadius}px rgba(251, 191, 36, ${glowAlpha}))`
          : "none",
        transition: "transform 160ms var(--ease-snappy), filter 180ms var(--ease-snappy)",
      }}
    >
      <g
        style={{
          transformOrigin: "12px 12px",
          transform: `scale(${coreScale.toFixed(3)})`,
          transition: "transform 160ms var(--ease-snappy)",
        }}
      >
        <circle cx="12" cy="12" r="4" />
      </g>
      <g
        style={{
          transformOrigin: "12px 12px",
          transform: `rotate(${rotation.toFixed(1)}deg) scale(${rayScale.toFixed(3)})`,
          opacity: rayOpacity,
          transition: "transform 160ms var(--ease-snappy), opacity 160ms var(--ease-snappy)",
        }}
      >
        <line x1="12" y1="2.2" x2="12" y2="4.8" />
        <line x1="12" y1="19.2" x2="12" y2="21.8" />
        <line x1="2.2" y1="12" x2="4.8" y2="12" />
        <line x1="19.2" y1="12" x2="21.8" y2="12" />
        <line x1="5.07" y1="5.07" x2="6.91" y2="6.91" />
        <line x1="17.09" y1="17.09" x2="18.93" y2="18.93" />
        <line x1="18.93" y1="5.07" x2="17.09" y2="6.91" />
        <line x1="6.91" y1="17.09" x2="5.07" y2="18.93" />
      </g>
    </svg>
  );
}

export interface AnimatedVolumeIconProps {
  value: number;
  muted?: boolean;
  active?: boolean;
  size?: number;
}

const MUTE_STROKE_LEN = 9;

export function AnimatedVolumeIcon({
  value,
  muted = false,
  active = false,
  size = 16,
}: AnimatedVolumeIconProps): JSX.Element {
  const clamped = Math.max(0, Math.min(100, value));
  const isSilent = muted || clamped === 0;
  const prevSilentRef = useRef(isSilent);
  const shakeTimerRef = useRef<number | null>(null);
  const [shaking, setShaking] = useState(false);

  useEffect(() => {
    const wasSilent = prevSilentRef.current;
    prevSilentRef.current = isSilent;

    if (!wasSilent && isSilent) {
      setShaking(true);
      if (shakeTimerRef.current !== null) {
        window.clearTimeout(shakeTimerRef.current);
      }
      shakeTimerRef.current = window.setTimeout(() => {
        shakeTimerRef.current = null;
        setShaking(false);
      }, 360);
    } else if (!isSilent && shaking) {
      setShaking(false);
    }
  }, [isSilent, shaking]);

  useEffect(() => {
    return () => {
      if (shakeTimerRef.current !== null) {
        window.clearTimeout(shakeTimerRef.current);
        shakeTimerRef.current = null;
      }
    };
  }, []);

  const showWave1 = !isSilent && clamped > 0;
  const wave1Progress = Math.min(1, clamped / 45);
  const wave1Scale = showWave1 ? 0.84 + wave1Progress * 0.16 : 0.42;
  const wave1Opacity = showWave1 ? 0.52 + wave1Progress * 0.48 : 0;

  const showWave2 = !isSilent && clamped >= 45;
  const wave2Progress = Math.max(0, Math.min(1, (clamped - 45) / 55));
  const wave2Scale = showWave2 ? 0.8 + wave2Progress * 0.2 : 0.45;
  const wave2Opacity = showWave2 ? 0.38 + wave2Progress * 0.62 : 0;

  return (
    <svg
      className={`slider-icon-vol${shaking ? " slider-icon-mute-shake" : ""}`}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.1"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      onAnimationEnd={() => {
        if (shakeTimerRef.current !== null) {
          window.clearTimeout(shakeTimerRef.current);
          shakeTimerRef.current = null;
        }
        setShaking(false);
      }}
    >
      {/* Speaker body */}
      <g
        style={{
          transformOrigin: "7px 12px",
          transform: active && !isSilent ? "translateX(-0.6px) scale(1.06)" : "translateX(0) scale(1)",
          transition: "transform 160ms var(--ease-snappy)",
        }}
      >
        <path d="M11 5L6 9H3v6h3l5 4V5z" />
      </g>

      {/* Inner acoustic wave */}
      <path
        d="M15.54 8.46a5 5 0 0 1 0 7.07"
        style={{
          transformOrigin: "12px 12px",
          transform: `scale(${wave1Scale.toFixed(3)})`,
          opacity: wave1Opacity,
          transition: "transform 180ms var(--ease-spring), opacity 150ms var(--ease-snappy)",
        }}
      />

      {/* Outer acoustic wave */}
      <path
        d="M19.07 4.93a10 10 0 0 1 0 14.14"
        style={{
          transformOrigin: "12px 12px",
          transform: `scale(${wave2Scale.toFixed(3)})`,
          opacity: wave2Opacity,
          transition: "transform 200ms var(--ease-spring), opacity 160ms var(--ease-snappy)",
        }}
      />

      {/* Mute cross drawn with stroke-dashoffset */}
      <path
        d="M22 9l-6 6"
        strokeDasharray={MUTE_STROKE_LEN}
        strokeDashoffset={isSilent ? 0 : MUTE_STROKE_LEN}
        style={{
          opacity: isSilent ? 1 : 0,
          transition:
            "stroke-dashoffset 180ms var(--ease-snappy), opacity 120ms var(--ease-snappy)",
        }}
      />
      <path
        d="M16 9l6 6"
        strokeDasharray={MUTE_STROKE_LEN}
        strokeDashoffset={isSilent ? 0 : MUTE_STROKE_LEN}
        style={{
          opacity: isSilent ? 1 : 0,
          transition:
            "stroke-dashoffset 180ms var(--ease-snappy), opacity 120ms var(--ease-snappy)",
          transitionDelay: isSilent ? "45ms" : "0ms",
        }}
      />
    </svg>
  );
}
