import type { UsageRequest } from "@t3tools/contracts/usage";
import { formatCount, formatTokens } from "@t3tools/shared/usageFormat";
import { T, useGT, useLocale, Var } from "gt-react";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { PROVIDER_PRESENTATION } from "../usageProviders";
import {
  formatDuration,
  formatMoney,
  formatSpeed,
  groupRequests,
  modelKey,
  requestSpeed,
  type Currency,
} from "./statistics.logic";
import { Name, ProviderName, StatisticsTable } from "./UsageStatistics";

const PAGE_SIZE = 50;
const ANY = "any";

export function RequestLog({
  requests,
  busy,
  currency,
  hour12,
}: {
  readonly requests: readonly UsageRequest[];
  readonly busy: boolean;
  readonly currency: Currency;
  readonly hour12: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [result, setResult] = useState(ANY);
  const [source, setSource] = useState(ANY);
  const [model, setModel] = useState(ANY);
  const [page, setPage] = useState(0);

  const sourceOf = (request: UsageRequest) =>
    request.endpoint ?? PROVIDER_PRESENTATION[request.provider].label;
  const matching = requests.filter(
    (request) =>
      (result === ANY || (result === "failed") === (request.failure !== undefined)) &&
      (source === ANY || sourceOf(request) === source) &&
      (model === ANY || modelKey(request) === model),
  );
  const pages = Math.max(1, Math.ceil(matching.length / PAGE_SIZE));
  // Filters and refreshes can leave fewer pages than the one shown.
  const shownPage = Math.min(page, pages - 1);
  const time = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12,
  });

  const duration = (ms: number | undefined) =>
    ms === undefined ? "-" : formatDuration(ms, locale);

  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-sm font-medium text-foreground">
          <T>Request log</T>
        </h2>
        <span className="me-auto text-xs text-muted-foreground tabular-nums">
          {formatCount(matching.length, locale)}
        </span>
        <Filter
          label={gt`Filter by result`}
          value={result}
          onChange={setResult}
          options={[
            { value: ANY, label: gt`All results` },
            { value: "completed", label: gt`Completed` },
            { value: "failed", label: gt`Failed` },
          ]}
        />
        <Filter
          label={gt`Filter by endpoint`}
          value={source}
          onChange={setSource}
          options={[
            { value: ANY, label: gt`All endpoints` },
            ...groupRequests(requests, sourceOf).map(({ key }) => ({ value: key, label: key })),
          ]}
        />
        <Filter
          label={gt`Filter by model`}
          value={model}
          onChange={setModel}
          options={[
            { value: ANY, label: gt`All models` },
            ...groupRequests(requests, modelKey).map(({ key, first }) => ({
              value: key,
              label: first.model,
            })),
          ]}
        />
      </div>
      <StatisticsTable
        dense
        busy={busy}
        empty={gt`No requests in this period.`}
        columns={[
          { label: gt`Time`, align: "left" },
          { label: gt`Result`, align: "left" },
          { label: gt`Endpoint`, align: "left" },
          { label: gt`Model`, align: "left" },
          { label: gt`Effort`, align: "left" },
          { label: gt`Protocol`, align: "left" },
          { label: gt`Duration` },
          { label: gt`First token` },
          { label: gt`New / cache / output` },
          { label: gt`Tokens/s` },
          { label: gt`Cost` },
        ]}
        rows={matching
          .slice(shownPage * PAGE_SIZE, (shownPage + 1) * PAGE_SIZE)
          .map((request, index) => {
            const { totals } = request;
            const speed = requestSpeed(request);
            return {
              key: `${request.atMs}:${index}`,
              cells: [
                time.format(request.atMs),
                <RequestResult key="result" failure={request.failure} />,
                <ProviderName
                  key="endpoint"
                  provider={request.provider}
                  name={sourceOf(request)}
                />,
                <Name key="model">{request.model}</Name>,
                request.effort ?? "-",
                request.protocol ?? "-",
                duration(request.durationMs),
                duration(request.firstTokenMs),
                [
                  totals.uncachedInputTokens + totals.cacheCreationTokens,
                  totals.cachedInputTokens,
                  totals.outputTokens,
                ]
                  .map((count) => formatTokens(count, locale))
                  .join(" / "),
                speed === null ? "-" : formatSpeed(speed, locale),
                request.costUsd === null ? "-" : formatMoney(request.costUsd, currency, locale),
              ],
            };
          })}
      />
      {pages > 1 ? (
        <div className="flex items-center justify-end gap-1 text-xs text-muted-foreground tabular-nums">
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt`Previous page`}
            disabled={shownPage === 0}
            onClick={() => setPage(shownPage - 1)}
          >
            <ChevronLeftIcon />
          </Button>
          <T>
            Page <Var>{shownPage + 1}</Var> of <Var>{pages}</Var>
          </T>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt`Next page`}
            disabled={shownPage === pages - 1}
            onClick={() => setPage(shownPage + 1)}
          >
            <ChevronRightIcon />
          </Button>
        </div>
      ) : null}
      <p className="text-xs text-muted-foreground">
        <T>
          Read from each agent's own session logs, retries included. A dash means the agent does not
          log that value.
        </T>
      </p>
    </section>
  );
}

function RequestResult({ failure }: { readonly failure: string | undefined }) {
  const gt = useGT();
  if (failure === undefined) return <T>Completed</T>;
  return (
    <SharedTooltipTrigger
      render={<span className="text-destructive" />}
      label={failure || gt`The log gives no reason.`}
    >
      <T>Failed</T>
    </SharedTooltipTrigger>
  );
}

function Filter({
  label,
  value,
  options,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly options: readonly { readonly value: string; readonly label: string }[];
  readonly onChange: (value: string) => void;
}) {
  return (
    <Select
      value={value}
      onValueChange={(next) => {
        if (next !== null) onChange(next);
      }}
    >
      <SelectTrigger
        aria-label={label}
        size="compact"
        variant="ghost"
        className="w-auto max-w-48 min-w-0"
      >
        <SelectValue>
          {options.find((option) => option.value === value)?.label ?? value}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
