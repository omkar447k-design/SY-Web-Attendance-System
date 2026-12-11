import React from 'react';

export function TimerRing({
  secondsRemaining,
  totalSeconds,
  remainingSec,
  totalSec,
  size = 86,
  stroke = 6
}) {
  const secs = secondsRemaining !== undefined ? secondsRemaining : (remainingSec ?? 0);
  const total = Math.max(1, totalSeconds !== undefined ? totalSeconds : (totalSec ?? 180));

  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const progress = Math.max(0, Math.min(1, secs / total));
  const strokeDashoffset = circumference * (1 - progress);

  let strokeColor = '#10B981'; // Emerald
  if (secs <= 15) strokeColor = '#EF4444'; // Rose
  else if (secs <= 45) strokeColor = '#F59E0B'; // Amber

  const mins = Math.floor(secs / 60);
  const remSecs = secs % 60;
  const displayLabel =
    secs >= 60 ? `${String(mins).padStart(2, '0')}:${String(remSecs).padStart(2, '0')}` : `${secs}s`;

  return (
    <div className="relative flex items-center justify-center" style={{ width: size, height: size }}>
      <svg width={size} height={size} className="transform -rotate-90">
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          stroke="rgba(51, 65, 85, 0.5)"
          strokeWidth={stroke}
          fill="transparent"
        />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          stroke={strokeColor}
          strokeWidth={stroke}
          fill="transparent"
          strokeDasharray={circumference}
          strokeDashoffset={strokeDashoffset}
          strokeLinecap="round"
          className="transition-all duration-300 ease-linear"
        />
      </svg>
      <div className="absolute flex flex-col items-center justify-center text-center">
        <span className="text-sm font-extrabold text-white leading-none font-mono">{displayLabel}</span>
      </div>
    </div>
  );
}
