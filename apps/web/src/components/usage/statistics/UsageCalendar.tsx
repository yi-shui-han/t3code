import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UsageProviderKind } from "@t3tools/contracts/usage";
import { formatCount, formatPercent, formatTokens, makeWindow } from "@t3tools/shared/usageFormat";
import { isModelCostUnknown, type MergedUsage } from "@t3tools/shared/usageMerge";
import { T, useGT, useLocale, Var } from "gt-react";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../../lib/utils";
import { useUsage } from "../../../state/usage";
import { Button } from "../../ui/button";
import { RefreshIcon } from "../../ui/refresh-icon";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Toggle, ToggleGroup } from "../../ui/toggle-group";
import { costTypeSegments, tokenTypeSegments } from "../usageBreakdown";
import { UsageShareBar } from "../UsageShareBar";
import {
  CNY_PER_USD,
  CURRENCIES,
  formatMoney,
  HEAT_LEVELS,
  heatLevel,
  mergeBuckets,
  modelKey,
  monthCells,
  shiftMonth,
  yearWindow,
  type Currency,
} from "./statistics.logic";
import { ProviderName, StatisticsCard, StatisticsTable } from "./UsageStatistics";

const ALL_MODELS = "all";
const FIRST_MODELS = 5;
const CURRENCY_LABELS: Record<Currency, string> = { USD: "$ USD", CNY: "¥ CNY" };
// The first week of 2024 began on a Monday.
const WEEK = Array.from({ length: 7 }, (_, day) => Date.UTC(2024, 0, day + 1));
const HEAT = Array.from({ length: HEAT_LEVELS + 1 }, (_, level) =>
  level === 0
    ? undefined
    : `color-mix(in oklab, var(--foreground) ${[0, 6, 14, 25, 40, 60][level]}%, transparent)`,
);

type Unit = "cost" | "tokens";
type View = "days" | "months";

export function UsageCalendar({
  selectedEnvironmentIds,
  hiddenProviders,
  currency,
  onCurrencyChange,
}: {
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly currency: Currency;
  readonly onCurrencyChange: (currency: Currency) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [now] = useState(() => makeWindow(1));
  const today: string = now.untilDay;
  const thisMonth = today.slice(0, 7);
  const [unit, setUnit] = useState<Unit>("cost");
  const [view, setView] = useState<View>("days");
  const [month, setMonth] = useState(thisMonth);
  const [day, setDay] = useState<string | null>(null);
  const [model, setModel] = useState(ALL_MODELS);
  const [showAllModels, setShowAllModels] = useState(false);
  // useUsage compares windows by identity, so each year keeps one.
  const [window, setWindow] = useState(() => yearWindow(today.slice(0, 4), today, now.timeZone));
  const [refreshing, setRefreshing] = useState(false);
  const { shown, isPending, refresh } = useUsage(window, selectedEnvironmentIds, hiddenProviders);

  const environments = shown?.environments ?? [];
  const year = month.slice(0, 4);
  const busy = isPending || refreshing || shown?.window !== window;
  const isCost = unit === "cost";
  const visible = mergeBuckets(environments, (bucket) => !hiddenProviders.has(bucket.provider));
  const models = visible.models.toSorted((left, right) => right.totalTokens - left.totalTokens);
  // A model picked earlier can be missing from another year.
  const activeModel = models.some((entry) => modelKey(entry) === model) ? model : ALL_MODELS;
  const matches = (prefix: string) =>
    mergeBuckets(
      environments,
      (bucket) =>
        bucket.day.startsWith(prefix) &&
        !hiddenProviders.has(bucket.provider) &&
        (activeModel === ALL_MODELS || modelKey(bucket) === activeModel),
    );
  const yearTotals = matches(year);
  const period = view === "days" ? matches(month) : yearTotals;
  const detail = day === null ? period : matches(day);

  const amount = (totals: { readonly costUsd: number; readonly totalTokens: number }) =>
    isCost ? totals.costUsd : totals.totalTokens;
  const format = (value: number) =>
    isCost ? formatMoney(value, currency, locale) : formatTokens(value, locale);
  const byDay = new Map(yearTotals.daily.map((entry) => [entry.day, entry]));
  const byMonth = Array.from({ length: 12 }, (_, index) => {
    const key = `${year}-${String(index + 1).padStart(2, "0")}`;
    const days = yearTotals.daily.filter((entry) => entry.day.startsWith(key));
    return { key, value: days.reduce((sum, entry) => sum + amount(entry), 0) };
  });
  const activeDays = period.daily.filter((entry) => entry.totalTokens > 0);
  const peakDay = Math.max(0, ...activeDays.map(amount));
  const peakMonth = Math.max(0, ...byMonth.map(({ value }) => value));

  const dateLabel = (value: string, options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" }).format(
      new Date(`${value.length === 7 ? `${value}-01` : value}T00:00:00Z`),
    );
  const periodLabel = view === "days" ? dateLabel(month, { year: "numeric", month: "long" }) : year;
  const detailLabel =
    day === null ? periodLabel : dateLabel(day, { month: "long", day: "numeric" });

  const showMonth = (next: string) => {
    if (next.slice(0, 4) !== year) {
      setWindow(yearWindow(next.slice(0, 4), today, now.timeZone));
    }
    setMonth(next);
    setDay(null);
  };
  const move = (by: number) => {
    const next = shiftMonth(month, view === "days" ? by : by * 12);
    showMonth(next > thisMonth ? thisMonth : next);
  };
  const refreshCalendar = () => {
    setRefreshing(true);
    void refresh().finally(() => setRefreshing(false));
  };

  const modelRows = detail.models.toSorted((left, right) => amount(right) - amount(left));

  return (
    <section className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="me-auto text-sm font-medium text-foreground">
          <T>Calendar</T>
        </h2>
        <Select
          value={activeModel}
          onValueChange={(value) => {
            if (value !== null) setModel(value);
          }}
        >
          <SelectTrigger
            aria-label={gt`Filter by model`}
            size="compact"
            variant="ghost"
            className="w-auto max-w-56 min-w-0"
          >
            <SelectValue>
              {activeModel === ALL_MODELS
                ? gt`All models`
                : models.find((entry) => modelKey(entry) === activeModel)?.model}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem value={ALL_MODELS}>
              <T>All models</T>
            </SelectItem>
            {models.map((entry) => (
              <SelectItem key={modelKey(entry)} value={modelKey(entry)}>
                <ProviderName provider={entry.provider} name={entry.model} />
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        {isCost ? (
          <ToggleGroup
            aria-label={gt`Currency`}
            variant="segmented"
            value={[currency]}
            onValueChange={(next) => {
              const value = CURRENCIES.find((option) => option === next[0]);
              if (value !== undefined) onCurrencyChange(value);
            }}
          >
            {CURRENCIES.map((option) => (
              <Toggle key={option} value={option}>
                {CURRENCY_LABELS[option]}
              </Toggle>
            ))}
          </ToggleGroup>
        ) : null}
        <ToggleGroup
          aria-label={gt`Usage metric`}
          variant="segmented"
          value={[unit]}
          onValueChange={(next) => {
            if (next[0] === "cost" || next[0] === "tokens") setUnit(next[0]);
          }}
        >
          <Toggle value="cost">
            <T>Cost</T>
          </Toggle>
          <Toggle value="tokens">
            <T>Tokens</T>
          </Toggle>
        </ToggleGroup>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={gt`Refresh usage`}
          aria-busy={refreshing}
          disabled={refreshing}
          onClick={refreshCalendar}
        >
          <RefreshIcon size="sm" refreshing={refreshing} />
        </Button>
      </div>

      <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <CalendarCards
          period={period}
          isCost={isCost}
          activeDays={activeDays.length}
          peak={format(peakDay)}
          currency={currency}
          busy={busy}
        />
      </dl>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_18rem]">
        <div className="flex min-w-0 flex-col gap-3">
          <div className="flex flex-wrap items-center gap-1">
            <ToggleGroup
              aria-label={gt`Calendar view`}
              variant="segmented"
              value={[view]}
              onValueChange={(next) => {
                if (next[0] !== "days" && next[0] !== "months") return;
                setView(next[0]);
                setDay(null);
              }}
            >
              <Toggle value="days">
                <T>Daily</T>
              </Toggle>
              <Toggle value="months">
                <T>Monthly</T>
              </Toggle>
            </ToggleGroup>
            <Button
              size="icon-sm"
              variant="ghost"
              className="ms-auto"
              aria-label={view === "days" ? gt`Previous month` : gt`Previous year`}
              onClick={() => move(-1)}
            >
              <ChevronLeftIcon />
            </Button>
            <span aria-live="polite" className="min-w-28 text-center text-sm text-foreground">
              {periodLabel}
            </span>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={view === "days" ? gt`Next month` : gt`Next year`}
              disabled={view === "days" ? month >= thisMonth : year >= today.slice(0, 4)}
              onClick={() => move(1)}
            >
              <ChevronRightIcon />
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={view === "days" && month === thisMonth}
              onClick={() => {
                setView("days");
                showMonth(thisMonth);
              }}
            >
              <T>This month</T>
            </Button>
          </div>

          {view === "days" ? (
            <div className={cn("transition-opacity", busy && "opacity-40")}>
              <div className="grid grid-cols-7 gap-1.5">
                {WEEK.map((weekday) => (
                  <span key={weekday} className="pb-1 text-center text-xs text-muted-foreground">
                    {new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" }).format(
                      weekday,
                    )}
                  </span>
                ))}
                {monthCells(month).map((cell, index) => {
                  // oxlint-disable-next-line react/no-array-index-key -- Blank cells have nothing else to be known by.
                  if (cell === null) return <span key={`blank-${index}`} aria-hidden />;
                  const value = amount(byDay.get(cell) ?? { costUsd: 0, totalTokens: 0 });
                  const level = heatLevel(value, peakDay);
                  return (
                    <button
                      key={cell}
                      type="button"
                      disabled={cell > today}
                      aria-pressed={day === cell}
                      aria-label={`${dateLabel(cell, { month: "long", day: "numeric" })}: ${format(value)}`}
                      onClick={() => setDay(day === cell ? null : cell)}
                      style={{ backgroundColor: HEAT[level] }}
                      className={cn(
                        "flex h-14 min-w-0 flex-col justify-between rounded-md border border-border p-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:opacity-40",
                        cell === today && "border-foreground/40",
                        day === cell && "ring-2 ring-foreground ring-inset",
                      )}
                    >
                      <span
                        className={cn(
                          "text-xs",
                          level === HEAT_LEVELS ? "text-background" : "text-muted-foreground",
                        )}
                      >
                        {Number(cell.slice(8))}
                      </span>
                      {value > 0 ? (
                        <span
                          className={cn(
                            "truncate text-2xs tabular-nums",
                            level === HEAT_LEVELS ? "text-background" : "text-foreground",
                          )}
                        >
                          {format(value)}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
              <div
                aria-hidden
                className="mt-2 flex items-center justify-end gap-1 text-2xs text-muted-foreground"
              >
                <T context="calendar heat legend, low usage">Less</T>
                {HEAT.map((color, level) => (
                  <span
                    key={color ?? "none"}
                    className={cn("size-2.5 rounded-xs", level === 0 && "border border-border")}
                    style={{ backgroundColor: color }}
                  />
                ))}
                <T context="calendar heat legend, high usage">More</T>
              </div>
            </div>
          ) : (
            <div
              className={cn(
                "grid h-64 grid-cols-12 gap-2 transition-opacity",
                busy && "opacity-40",
              )}
            >
              {byMonth.map(({ key, value }) => (
                <button
                  key={key}
                  type="button"
                  disabled={key > thisMonth}
                  aria-label={`${dateLabel(key, { year: "numeric", month: "long" })}: ${format(value)}`}
                  onClick={() => {
                    setView("days");
                    showMonth(key);
                  }}
                  className="group flex min-w-0 flex-col items-center gap-1 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:opacity-40"
                >
                  <span className="hidden max-w-full truncate text-2xs text-muted-foreground tabular-nums sm:block">
                    {value > 0 ? format(value) : ""}
                  </span>
                  <span className="flex w-full flex-1 items-end justify-center">
                    <span
                      className="w-full max-w-10 rounded-t-sm bg-foreground/50 transition-colors group-hover:bg-foreground/80"
                      style={{ height: peakMonth > 0 ? `${(value / peakMonth) * 100}%` : 0 }}
                    />
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {dateLabel(key, { month: "short" })}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>

        <aside aria-live="polite" className="flex min-w-0 flex-col gap-4">
          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>{detailLabel}</span>
              {day === null ? null : (
                <Button size="xs" variant="ghost" onClick={() => setDay(null)}>
                  <T>Whole month</T>
                </Button>
              )}
            </div>
            <p className="text-3xl font-semibold text-foreground tabular-nums">
              {format(amount(detail))}
            </p>
            <p className="text-xs text-muted-foreground">
              {isCost
                ? gt`${{ tokens: formatTokens(detail.totalTokens, locale) }} tokens`
                : formatMoney(detail.costUsd, currency, locale)}
              {" · "}
              {gt`${{ count: formatCount(detail.records, locale) }} records`}
            </p>
          </div>
          {isCost ? (
            <UsageShareBar
              label={gt`Cost by type`}
              segments={costTypeSegments(detail.categoryCost)}
              format={format}
            />
          ) : (
            <UsageShareBar
              label={gt`Tokens by type`}
              segments={tokenTypeSegments(detail)}
              format={format}
            />
          )}
        </aside>
      </div>

      <div className="flex flex-col gap-1">
        <StatisticsTable
          busy={busy}
          empty={gt`No activity in this period.`}
          columns={[
            { label: gt`Model`, align: "left" },
            { label: gt`Cost` },
            { label: gt`Tokens` },
            { label: gt`Cached input` },
            { label: gt({ context: "output tokens" })`Output` },
            { label: gt({ context: "column heading, percentage share" })`Share` },
          ]}
          rows={(showAllModels ? modelRows : modelRows.slice(0, FIRST_MODELS)).map((row) => ({
            key: modelKey(row),
            cells: [
              <ProviderName key="model" provider={row.provider} name={row.model} />,
              isModelCostUnknown(row) ? "-" : formatMoney(row.costUsd, currency, locale),
              formatTokens(row.totalTokens, locale),
              formatTokens(row.tokens.cachedInputTokens, locale),
              formatTokens(row.tokens.outputTokens, locale),
              formatPercent(isCost ? row.costShare : row.tokenShare, undefined, locale),
            ],
          }))}
        />
        {modelRows.length > FIRST_MODELS ? (
          <Button
            size="xs"
            variant="ghost"
            className="self-end"
            onClick={() => setShowAllModels(!showAllModels)}
          >
            {showAllModels
              ? gt`Show fewer`
              : gt`Show all ${{ count: formatCount(modelRows.length, locale) }} models`}
          </Button>
        ) : null}
        <p className="text-xs text-muted-foreground">
          <T>
            Costs are estimates at API prices, not a bill. CNY uses a fixed rate of{" "}
            <Var>{CNY_PER_USD}</Var> per USD.
          </T>
        </p>
      </div>
    </section>
  );
}

function CalendarCards({
  period,
  isCost,
  activeDays,
  peak,
  currency,
  busy,
}: {
  readonly period: MergedUsage;
  readonly isCost: boolean;
  readonly activeDays: number;
  readonly peak: string;
  readonly currency: Currency;
  readonly busy: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const money = (value: number) => formatMoney(value, currency, locale);
  const tokens = (value: number) => formatTokens(value, locale);
  const { categoryCost } = period;
  const input = period.totalTokens - period.outputTokens;
  const cacheShare = formatPercent(
    input === 0 ? 0 : period.cachedInputTokens / input,
    undefined,
    locale,
  );
  return (
    <>
      <StatisticsCard
        busy={busy}
        label={isCost ? gt`API value` : gt`Processed tokens`}
        value={isCost ? money(period.costUsd) : tokens(period.totalTokens)}
        detail={
          isCost
            ? gt`${{ tokens: tokens(period.totalTokens) }} tokens`
            : gt`${{ count: formatCount(period.records, locale) }} records`
        }
      />
      <StatisticsCard
        busy={busy}
        label={isCost ? gt`Input cost` : gt`Input tokens`}
        value={
          isCost
            ? money(categoryCost.input + categoryCost.cacheRead + categoryCost.cacheWrite)
            : tokens(input)
        }
        detail={gt`${{ share: cacheShare }} from cache`}
      />
      <StatisticsCard
        busy={busy}
        label={isCost ? gt`Output cost` : gt`Output tokens`}
        value={isCost ? money(categoryCost.output) : tokens(period.outputTokens)}
        detail={gt`${{ tokens: tokens(period.reasoningTokens) }} thinking`}
      />
      <StatisticsCard
        busy={busy}
        label={gt`Active days`}
        value={formatCount(activeDays, locale)}
        detail={gt`Busiest day ${{ amount: peak }}`}
      />
    </>
  );
}
