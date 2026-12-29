import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UsageRequest } from "@t3tools/contracts/usage";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useState } from "react";

import { serverEnvironment } from "./server";

export interface UsageRequestsView {
  readonly sinceMs: number;
  /** Newest first. */
  readonly requests: readonly UsageRequest[];
  readonly truncated: boolean;
  /** An environment failed to answer; an older server does not know the question. */
  readonly failed: boolean;
}

// Two servers can read one folder, as Windows and its WSL do.
const requestKey = (request: UsageRequest) =>
  `${request.provider}\0${request.atMs}\0${request.model}\0${request.totals.outputTokens}\0${request.failure ?? ""}`;

const usageRequestsAtom = Atom.family((key: string) =>
  Atom.make((get): UsageRequestsView & { readonly pending: boolean } => {
    const { environmentIds, sinceMs } = JSON.parse(key) as {
      readonly environmentIds: readonly EnvironmentId[];
      readonly sinceMs: number;
    };
    const requests = new Map<string, UsageRequest>();
    let truncated = false;
    let failed = false;
    let pending = false;
    for (const environmentId of environmentIds) {
      const result = get(serverEnvironment.usageRequests({ environmentId, input: { sinceMs } }));
      const answer = AsyncResult.getOrElse(result, () => null);
      if (answer === null) {
        if (result._tag === "Failure") failed = true;
        else pending = true;
        continue;
      }
      truncated ||= answer.truncated;
      for (const request of answer.requests) requests.set(requestKey(request), request);
    }
    return {
      sinceMs,
      requests: [...requests.values()].toSorted((left, right) => right.atMs - left.atMs),
      truncated,
      failed,
      pending,
    };
  }).pipe(Atom.withLabel("web-usage:requests")),
);

/** Requests since `sinceMs`. While a new range loads, `shown` keeps the previous one. */
export function useUsageRequests(environmentIds: readonly EnvironmentId[], sinceMs: number) {
  const { pending, ...view } = useAtomValue(
    usageRequestsAtom(JSON.stringify({ environmentIds: environmentIds.toSorted(), sinceMs })),
  );
  const [last, setLast] = useState<UsageRequestsView | null>(null);
  if (!pending && (last?.sinceMs !== view.sinceMs || last.requests !== view.requests)) {
    setLast(view);
  }
  return { shown: pending ? last : view, pending };
}
