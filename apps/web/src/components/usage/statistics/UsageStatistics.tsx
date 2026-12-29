import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UsageProviderKind } from "@t3tools/contracts/usage";
import { useState, type ReactNode } from "react";

import { cn } from "../../../lib/utils";
import { ProviderInstanceIcon } from "../../chat/ProviderInstanceIcon";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { PROVIDER_PRESENTATION } from "../usageProviders";
import { RequestStatistics } from "./RequestStatistics";
import type { Currency } from "./statistics.logic";
import { UsageCalendar } from "./UsageCalendar";

export function UsageStatistics({
  selectedEnvironmentIds,
  readableEnvironmentIds,
  hiddenProviders,
  hour12,
}: {
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly readableEnvironmentIds: readonly EnvironmentId[];
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly hour12: boolean;
}) {
  const [currency, setCurrency] = useState<Currency>("USD");
  return (
    <div className="flex flex-col gap-10">
      <UsageCalendar
        selectedEnvironmentIds={selectedEnvironmentIds}
        hiddenProviders={hiddenProviders}
        currency={currency}
        onCurrencyChange={setCurrency}
      />
      <RequestStatistics
        environmentIds={readableEnvironmentIds}
        hiddenProviders={hiddenProviders}
        currency={currency}
        hour12={hour12}
      />
    </div>
  );
}

export function StatisticsCard({
  label,
  value,
  detail,
  busy,
}: {
  readonly label: string;
  readonly value: string;
  readonly detail: ReactNode;
  readonly busy: boolean;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1 rounded-lg border border-border p-3">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd
        className={cn(
          "truncate text-2xl font-semibold text-foreground tabular-nums transition-opacity",
          busy && "opacity-40",
        )}
      >
        {value}
      </dd>
      <dd className="text-xs text-muted-foreground">{detail}</dd>
    </div>
  );
}

/** A name that can be cut short, readable in full on hover. */
export function Name({ children }: { readonly children: string }) {
  return (
    <SharedTooltipTrigger render={<span className="block min-w-0 truncate" />} label={children}>
      {children}
    </SharedTooltipTrigger>
  );
}

export function ProviderName({
  provider,
  name,
}: {
  readonly provider: UsageProviderKind;
  readonly name: string;
}) {
  const { driverKind, label } = PROVIDER_PRESENTATION[provider];
  return (
    <span className="flex min-w-0 items-center gap-2 text-foreground">
      <ProviderInstanceIcon driverKind={driverKind} displayName={label} iconClassName="size-3.5" />
      <Name>{name}</Name>
    </span>
  );
}

export interface Column {
  readonly label: string;
  /** Explains the column on hover. */
  readonly hint?: string;
  readonly align?: "left";
}

export interface Row {
  readonly key: string;
  /** One per column. */
  readonly cells: readonly ReactNode[];
}

export function StatisticsTable({
  columns,
  rows,
  empty,
  busy,
  dense = false,
}: {
  readonly columns: readonly Column[];
  readonly rows: readonly Row[];
  readonly empty: string;
  readonly busy: boolean;
  /** Smaller, for tables with many columns. */
  readonly dense?: boolean;
}) {
  const padding = dense ? "px-1.5" : "px-3";
  const alignment = (index: number) => (columns[index]?.align === "left" ? "text-left" : undefined);
  return (
    <div className="overflow-x-auto">
      <table
        className={cn(
          "w-full transition-opacity",
          dense ? "text-xs" : "text-sm",
          busy && "opacity-40",
        )}
      >
        <thead>
          <tr className="border-b border-border text-right text-xs whitespace-nowrap text-muted-foreground">
            {columns.map(({ label, hint }, index) => (
              <th
                key={label}
                className={cn(padding, "py-2 font-normal first:pl-2", alignment(index))}
              >
                {hint === undefined ? (
                  label
                ) : (
                  <SharedTooltipTrigger render={<span />} label={hint}>
                    {label}
                  </SharedTooltipTrigger>
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr>
              <td colSpan={columns.length} className="py-6 text-center text-muted-foreground">
                {empty}
              </td>
            </tr>
          ) : (
            rows.map(({ key, cells }) => (
              <tr
                key={key}
                className="border-b border-border/50 text-right whitespace-nowrap text-muted-foreground tabular-nums hover:bg-muted/50"
              >
                {cells.map((cell, index) => (
                  <td
                    key={columns[index]?.label}
                    className={cn(padding, "max-w-56 py-2 first:pl-2", alignment(index))}
                  >
                    {cell}
                  </td>
                ))}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}
