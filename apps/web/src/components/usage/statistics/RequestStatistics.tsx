import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UsageProviderKind } from "@t3tools/contracts/usage";
import {
  formatCount,
  formatDateTimeShort,
  formatPercent,
  formatTokens,
} from "@t3tools/shared/usageFormat";
import { msg, T, useGT, useLocale, useMessages, Var } from "gt-react";
import { useState } from "react";

import { useUsageRequests } from "../../../state/usageRequests";
import { Button } from "../../ui/button";
import { RefreshIcon } from "../../ui/refresh-icon";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { Skeleton } from "../../ui/skeleton";
import { Toggle, ToggleGroup } from "../../ui/toggle-group";
import { PROVIDER_PRESENTATION } from "../usageProviders";
import { ModelShareChart, TokenSeriesChart } from "./RequestCharts";
import { RequestLog } from "./RequestLog";
import {
  formatDuration,
  formatMoney,
  formatSpeed,
  groupRequests,
  modelKey,
  REQUEST_RANGES,
  requestSeries,
  sumRequests,
  type Currency,
  type RequestRange,
  type RequestTotals,
} from "./statistics.logic";
import { ProviderName, StatisticsCard, StatisticsTable } from "./UsageStatistics";

const RANGE_LABELS = {
  6: msg("6 hours"),
  24: msg("24 hours"),
  72: msg("3 days"),
  168: msg("7 days"),
  720: msg("30 days"),
} satisfies Record<RequestRange, unknown>;
const TOP_MODELS = 10;

const since = (range: RequestRange) => Date.now() - range * 3_600_000;

export function RequestStatistics({
  environmentIds,
  hiddenProviders,
  currency,
  hour12,
}: {
  readonly environmentIds: readonly EnvironmentId[];
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly currency: Currency;
  readonly hour12: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const [picked, setPicked] = useState<{ range: RequestRange; sinceMs: number }>(() => ({
    range: 24,
    sinceMs: since(24),
  }));
  const { shown, pending } = useUsageRequests(environmentIds, picked.sinceMs);
  const requests = (shown?.requests ?? []).filter(
    (request) => !hiddenProviders.has(request.provider),
  );
  const totals = sumRequests(requests);
  // The kept answer of another range would not fit this range's steps.
  const series = requestSeries(requests, picked.range, picked.sinceMs);
  const models = groupRequests(requests, modelKey);
  const endpoints = groupRequests(requests, ({ endpoint }) => endpoint);

  const share = (part: number, whole: number) =>
    formatPercent(whole === 0 ? 0 : part / whole, undefined, locale);
  const cost = (value: number | null) =>
    value === null ? "-" : formatMoney(value, currency, locale);
  const speed = (value: number | null) => (value === null ? "-" : formatSpeed(value, locale));
  const duration = (value: number | null) => (value === null ? "-" : formatDuration(value, locale));
  const speedHint = gt`Output tokens divided by request time, including the wait for the first token`;

  const failed = ({ failed: count, requests: all }: RequestTotals) =>
    count === 0 ? (
      "0"
    ) : (
      <span className="text-destructive">
        {formatCount(count, locale)} ({share(count, all)})
      </span>
    );
  const columns = {
    requests: { label: gt`Requests` },
    failed: { label: gt`Failed` },
    time: { label: gt`Average time` },
    speed: { label: gt`Tokens/s`, hint: speedHint },
    input: { label: gt({ context: "input tokens" })`Input` },
    cache: { label: gt`Cache hits` },
    output: { label: gt({ context: "output tokens" })`Output` },
    cost: { label: gt`Cost` },
  };
  const figures = (row: RequestTotals) => ({
    requests: formatCount(row.requests, locale),
    failed: failed(row),
    time: duration(row.averageMs),
    speed: speed(row.tokensPerSecond),
    input: formatTokens(row.inputTokens, locale),
    cache: share(row.cachedTokens, row.inputTokens),
    output: formatTokens(row.outputTokens, locale),
    cost: cost(row.costUsd),
  });
  const empty = gt`No requests in this period.`;

  return (
    <>
      <section className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="me-auto text-sm font-medium text-foreground">
            <T>Requests</T>
          </h2>
          <ToggleGroup
            aria-label={gt`Request period`}
            variant="segmented"
            value={[String(picked.range)]}
            onValueChange={(next) => {
              const range = REQUEST_RANGES.find((option) => String(option) === next[0]);
              if (range !== undefined) setPicked({ range, sinceMs: since(range) });
            }}
          >
            {REQUEST_RANGES.map((range) => (
              <Toggle key={range} value={String(range)}>
                {m(RANGE_LABELS[range])}
              </Toggle>
            ))}
          </ToggleGroup>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt`Refresh requests`}
            aria-busy={pending}
            disabled={pending}
            onClick={() => setPicked({ range: picked.range, sinceMs: since(picked.range) })}
          >
            <RefreshIcon size="sm" refreshing={pending} />
          </Button>
        </div>

        {shown?.failed ? (
          <p className="text-xs text-muted-foreground">
            <T>
              Some environments could not list their requests. They may run an older version of T3
              Code.
            </T>
          </p>
        ) : null}
        {shown?.truncated ? (
          <p className="text-xs text-muted-foreground">
            <T>
              Only the newest <Var>{formatCount(shown.requests.length, locale)}</Var> requests are
              counted.
            </T>
          </p>
        ) : null}

        {shown === null ? (
          <Skeleton className="h-64 w-full" />
        ) : (
          <>
            <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              <StatisticsCard
                busy={pending}
                label={gt`Requests`}
                value={formatCount(totals.requests, locale)}
                detail={gt`${{ count: formatCount(totals.failed, locale) }} failed (${{ share: share(totals.failed, totals.requests) }})`}
              />
              <StatisticsCard
                busy={pending}
                label={gt`Average time`}
                value={duration(totals.averageMs)}
                detail={
                  <SharedTooltipTrigger render={<span />} label={speedHint}>
                    {gt`${{ speed: speed(totals.tokensPerSecond) }} tokens/s`}
                  </SharedTooltipTrigger>
                }
              />
              <StatisticsCard
                busy={pending}
                label={gt`Input tokens`}
                value={formatTokens(totals.inputTokens, locale)}
                detail={gt`${{ share: share(totals.cachedTokens, totals.inputTokens) }} from cache`}
              />
              <StatisticsCard
                busy={pending}
                label={gt`Output tokens`}
                value={formatTokens(totals.outputTokens, locale)}
                detail={cost(totals.costUsd)}
              />
            </dl>
            <div className="grid gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
              <TokenSeriesChart {...series} hour12={hour12} busy={pending} />
              <ModelShareChart groups={models} busy={pending} />
            </div>
            <h3 className="text-sm font-medium text-foreground">
              <T>By provider</T>
            </h3>
            <StatisticsTable
              busy={pending}
              empty={empty}
              columns={[
                { label: gt`Provider`, align: "left" },
                columns.requests,
                columns.failed,
                columns.time,
                columns.speed,
                columns.cost,
              ]}
              rows={groupRequests(requests, ({ provider }) => provider).map(
                ({ key, first: { provider }, totals: row }) => {
                  const figure = figures(row);
                  const { label } = PROVIDER_PRESENTATION[provider];
                  return {
                    key,
                    cells: [
                      <ProviderName key="provider" provider={provider} name={label} />,
                      figure.requests,
                      figure.failed,
                      figure.time,
                      figure.speed,
                      figure.cost,
                    ],
                  };
                },
              )}
            />
            {endpoints.length === 0 ? null : (
              <>
                <h3 className="text-sm font-medium text-foreground">
                  <T>By endpoint</T>
                </h3>
                <StatisticsTable
                  busy={pending}
                  empty={empty}
                  columns={[
                    { label: gt`Endpoint`, align: "left" },
                    columns.requests,
                    columns.failed,
                    columns.input,
                    columns.cache,
                    columns.output,
                    columns.cost,
                    { label: gt`Last used` },
                  ]}
                  rows={endpoints.map(({ key, first, totals: row }) => {
                    const figure = figures(row);
                    const lastUsed = new Date(row.lastAtMs).toISOString();
                    return {
                      key,
                      cells: [
                        <ProviderName key="endpoint" provider={first.provider} name={key} />,
                        figure.requests,
                        figure.failed,
                        figure.input,
                        figure.cache,
                        figure.output,
                        figure.cost,
                        formatDateTimeShort(lastUsed, undefined, hour12, locale),
                      ],
                    };
                  })}
                />
              </>
            )}
            <h3 className="text-sm font-medium text-foreground">
              <T>By model</T>
            </h3>
            <StatisticsTable
              busy={pending}
              empty={empty}
              columns={[
                { label: gt`Model`, align: "left" },
                columns.requests,
                columns.input,
                columns.cache,
                columns.output,
                columns.time,
                columns.speed,
                columns.cost,
              ]}
              rows={models.slice(0, TOP_MODELS).map(({ key, first, totals: row }) => {
                const figure = figures(row);
                return {
                  key,
                  cells: [
                    <ProviderName key="model" provider={first.provider} name={first.model} />,
                    figure.requests,
                    figure.input,
                    figure.cache,
                    figure.output,
                    figure.time,
                    figure.speed,
                    figure.cost,
                  ],
                };
              })}
            />
          </>
        )}
      </section>
      {shown === null ? null : (
        <RequestLog requests={requests} busy={pending} currency={currency} hour12={hour12} />
      )}
    </>
  );
}
