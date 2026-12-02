"use client";

import PropTypes from "prop-types";
import Card from "@/shared/components/Card";

const fmt = (n) => new Intl.NumberFormat().format(n || 0);
const fmtCost = (n) => `$${(n || 0).toFixed(2)}`;

export default function OverviewCards({ stats }) {
  return (
    <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-5 sm:gap-4">
      <Card className="flex min-w-0 flex-col items-center text-center gap-1 px-3 py-3 sm:px-4">
        <span className="text-text-muted text-xs uppercase font-semibold sm:text-sm">Execution Records</span>
        <span className="w-full truncate text-lg font-bold xl:text-xl" title={fmt(stats.totalRequests)}>{fmt(stats.totalRequests)}</span>
        {(stats.failedAttempts > 0 || stats.cancelledAttempts > 0) && (
          <span className="text-[10px] text-text-muted">{fmt(stats.failedAttempts)} failed · {fmt(stats.cancelledAttempts)} cancelled</span>
        )}
        {stats.retryMeasuredRecords > 0 && (
          <span className="text-[10px] text-text-muted">{fmt(stats.extraAttempts)} extra dispatches · {fmt(stats.retriedRequests)} retried routes</span>
        )}
        {stats.totalRequests > (stats.retryMeasuredRecords || 0) && (
          <span className="text-[10px] text-text-muted">Retry counts unavailable for older or non-chat records</span>
        )}
      </Card>
      <Card className="flex min-w-0 flex-col items-center text-center gap-1 px-3 py-3 sm:px-4">
        <span className="text-text-muted text-xs uppercase font-semibold sm:text-sm">Total Input Tokens</span>
        <span className="w-full truncate text-lg font-bold text-primary xl:text-xl" title={fmt(stats.totalPromptTokens)}>{fmt(stats.totalPromptTokens)}</span>
      </Card>
      <Card className="flex min-w-0 flex-col items-center text-center gap-1 px-3 py-3 sm:px-4">
        <span className="text-text-muted text-xs uppercase font-semibold sm:text-sm">Cached Tokens</span>
        <span className="w-full truncate text-lg font-bold text-info xl:text-xl" title={fmt(stats.totalCachedTokens)}>{fmt(stats.totalCachedTokens)}</span>
      </Card>
      <Card className="flex min-w-0 flex-col items-center text-center gap-1 px-3 py-3 sm:px-4">
        <span className="text-text-muted text-xs uppercase font-semibold sm:text-sm">Output Tokens</span>
        <span className="w-full truncate text-lg font-bold text-success xl:text-xl" title={fmt(stats.totalCompletionTokens)}>{fmt(stats.totalCompletionTokens)}</span>
      </Card>
      <Card className="flex min-w-0 flex-col items-center text-center gap-1 px-3 py-3 sm:px-4">
        <span className="text-text-muted text-xs uppercase font-semibold sm:text-sm">API Estimate</span>
        <span className="w-full truncate text-lg font-bold text-warning xl:text-xl">{stats.totalRequests && stats.totalUnknownCostRequests === stats.totalRequests ? "Unknown" : `~${fmtCost(stats.totalCost)}`}{stats.totalUnknownCostRequests > 0 && stats.totalUnknownCostRequests < stats.totalRequests ? " + unknown" : ""}</span>
        <span className="text-[10px] text-text-muted">API-equivalent rates</span>
        {stats.totalUnknownCostRequests > 0 && <span className="text-[10px] text-text-muted">{stats.totalUnknownCostRequests} requests have unknown cost</span>}
        {stats.totalEstimatedTokenRequests > 0 && <span className="text-[10px] text-text-muted">{stats.totalEstimatedTokenRequests} requests use estimated tokens</span>}
      </Card>
    </div>
  );
}

OverviewCards.propTypes = {
  stats: PropTypes.object.isRequired,
};
