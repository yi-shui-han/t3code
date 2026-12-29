import { formatDateTimeShort, formatPercent, formatTokens } from "@t3tools/shared/usageFormat";
import { T, useGT, useLocale, Var } from "gt-react";
import { useState } from "react";

import { cn } from "../../../lib/utils";
import type { RequestGroup, SeriesPoint } from "./statistics.logic";
import { Name } from "./UsageStatistics";

const WIDTH = 720;
const HEIGHT = 180;
const LINES = [
  { key: "input", color: "#3b82f6" },
  { key: "cached", color: "#f59e0b" },
  { key: "output", color: "#10b981" },
] as const;
const SLICE_COLORS = ["#3b82f6", "#10b981", "#f59e0b", "#ef4444", "#8b5cf6", "#ec4899", "#8b8b8b"];
const TOP_SLICES = 6;

/** The next 1, 2 or 5 times a power of ten, so grid lines fall on round numbers. */
function roundUp(value: number): number {
  if (value <= 0) return 1;
  const power = 10 ** Math.floor(Math.log10(value));
  return ([1, 2, 5].find((step) => step * power >= value) ?? 10) * power;
}

export function TokenSeriesChart({
  points,
  minutes,
  hour12,
  busy,
}: {
  readonly points: readonly SeriesPoint[];
  readonly minutes: number;
  readonly hour12: boolean;
  readonly busy: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [hovered, setHovered] = useState<number | null>(null);
  const peak = roundUp(
    Math.max(...points.flatMap(({ input, cached, output }) => [input, cached, output])),
  );
  const x = (index: number) => (index / Math.max(1, points.length - 1)) * WIDTH;
  const y = (value: number) => HEIGHT - (value / peak) * HEIGHT;
  const labels = {
    input: gt({ context: "input tokens" })`Input`,
    cached: gt`Cache hits`,
    output: gt({ context: "output tokens" })`Output`,
  };
  const time = (point: SeriesPoint | undefined) =>
    point === undefined
      ? ""
      : formatDateTimeShort(new Date(point.atMs).toISOString(), undefined, hour12, locale);
  const point = hovered === null ? undefined : points[hovered];
  const total = (key: (typeof LINES)[number]["key"]) =>
    points.reduce((sum, entry) => sum + entry[key], 0);

  return (
    <figure className={cn("flex min-w-0 flex-col gap-2 transition-opacity", busy && "opacity-40")}>
      <figcaption className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span className="text-sm font-medium text-foreground">
          <T>Tokens over time</T>
        </span>
        {LINES.map(({ key, color }) => (
          <span key={key} className="flex items-center gap-1.5">
            <span aria-hidden className="size-2 rounded-xs" style={{ backgroundColor: color }} />
            {labels[key]}
            <span className="text-foreground tabular-nums">
              {formatTokens(point?.[key] ?? total(key), locale)}
            </span>
          </span>
        ))}
        <span className="ms-auto tabular-nums">
          {point === undefined ? (
            <T>
              <Var>{minutes}</Var> min per point
            </T>
          ) : (
            time(point)
          )}
        </span>
      </figcaption>
      <div className="flex gap-2">
        <div
          aria-hidden
          className="flex h-44 flex-col justify-between text-right text-2xs text-muted-foreground tabular-nums"
        >
          <span>{formatTokens(peak, locale)}</span>
          <span>{formatTokens(peak / 2, locale)}</span>
          <span>0</span>
        </div>
        <svg
          role="img"
          aria-label={gt`Tokens over time`}
          viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
          preserveAspectRatio="none"
          className="h-44 min-w-0 flex-1 overflow-visible"
          onPointerMove={(event) => {
            const box = event.currentTarget.getBoundingClientRect();
            const at = (event.clientX - box.left) / box.width;
            setHovered(
              Math.max(0, Math.min(points.length - 1, Math.round(at * (points.length - 1)))),
            );
          }}
          onPointerLeave={() => setHovered(null)}
        >
          {[0, HEIGHT / 2, HEIGHT].map((line) => (
            <line
              key={line}
              x2={WIDTH}
              y1={line}
              y2={line}
              className="stroke-border"
              vectorEffect="non-scaling-stroke"
            />
          ))}
          {LINES.map(({ key, color }) => (
            <polyline
              key={key}
              fill="none"
              stroke={color}
              strokeWidth={1.75}
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
              points={points.map((entry, index) => `${x(index)},${y(entry[key])}`).join(" ")}
            />
          ))}
          {hovered === null ? null : (
            <line
              x1={x(hovered)}
              x2={x(hovered)}
              y2={HEIGHT}
              className="stroke-muted-foreground"
              vectorEffect="non-scaling-stroke"
            />
          )}
        </svg>
      </div>
      <div aria-hidden className="flex justify-between ps-10 text-2xs text-muted-foreground">
        <span>{time(points[0])}</span>
        <span>{time(points[Math.floor(points.length / 2)])}</span>
        <span>{time(points.at(-1))}</span>
      </div>
    </figure>
  );
}

export function ModelShareChart({
  groups,
  busy,
}: {
  readonly groups: readonly RequestGroup[];
  readonly busy: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const total = groups.reduce((sum, { totals }) => sum + totals.requests, 0);
  const rest = groups.slice(TOP_SLICES).reduce((sum, { totals }) => sum + totals.requests, 0);
  const counts = [
    ...groups.slice(0, TOP_SLICES).map(({ key, first, totals }) => ({
      key,
      label: first.model,
      value: totals.requests,
    })),
    ...(rest > 0 ? [{ key: "other", label: gt`Other`, value: rest }] : []),
  ];
  const slices = counts.map((slice, index) => ({
    ...slice,
    color: SLICE_COLORS[index]!,
    share: slice.value / total,
    start: counts.slice(0, index).reduce((sum, { value }) => sum + value, 0) / total,
  }));

  return (
    <figure className={cn("flex min-w-0 flex-col gap-3 transition-opacity", busy && "opacity-40")}>
      <figcaption className="text-sm font-medium text-foreground">
        <T>Requests by model</T>
      </figcaption>
      <div className="flex items-center gap-4">
        <svg aria-hidden viewBox="0 0 42 42" className="size-32 shrink-0 -rotate-90">
          <circle
            cx={21}
            cy={21}
            r={15.9155}
            fill="none"
            strokeWidth={5}
            className="stroke-muted"
          />
          {/* This radius makes the circumference 100, so dash lengths are percentages. */}
          {slices.map(({ key, color, share, start }) => (
            <circle
              key={key}
              cx={21}
              cy={21}
              r={15.9155}
              fill="none"
              stroke={color}
              strokeWidth={5}
              strokeDasharray={`${share * 100} ${100 - share * 100}`}
              strokeDashoffset={-start * 100}
            />
          ))}
        </svg>
        <ul className="flex min-w-0 flex-1 flex-col gap-1.5 text-xs">
          {slices.map(({ key, label, color, share }) => (
            <li key={key} className="flex items-center gap-2">
              <span
                aria-hidden
                className="size-2 shrink-0 rounded-full"
                style={{ backgroundColor: color }}
              />
              <span className="min-w-0 flex-1 text-muted-foreground">
                <Name>{label}</Name>
              </span>
              <span className="text-foreground tabular-nums">
                {formatPercent(share, 0, locale)}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </figure>
  );
}
