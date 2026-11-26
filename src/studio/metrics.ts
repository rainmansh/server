import { attributionStats } from "@rain-man/db/internal/data";

export type PaywallMetrics = {
  paywallId: string;
  usersShown: number;
  impressions: number;
  usersConverted: number;
  purchases: number;
  conversion: number;
  revenueCents: number;
  currency: string | null;
};

export type Metrics = {
  usersShown: number;
  impressions: number;
  usersConverted: number;
  purchases: number;
  conversion: number;
  revenueCents: number;
  currency: string | null;
  byPaywall: PaywallMetrics[];
};

export function conversionRate(converted: number, shown: number) {
  if (shown === 0) return 0;
  return converted / shown;
}

export async function getMetrics(projectId: string, paywallIds: string[]): Promise<Metrics> {
  const stats = await attributionStats(projectId, paywallIds);
  return {
    usersShown: stats.usersShown,
    impressions: stats.impressions,
    usersConverted: stats.usersConverted,
    purchases: stats.purchases,
    conversion: conversionRate(stats.usersConverted, stats.usersShown),
    revenueCents: stats.revenueCents,
    currency: stats.currency,
    byPaywall: stats.byPaywall.map((item) => ({
      ...item,
      conversion: conversionRate(item.usersConverted, item.usersShown),
    })),
  };
}

export function formatPercent(value: number) {
  return `${Math.round(value * 100)}%`;
}

export function formatRevenue(cents: number, currency: string | null) {
  if (!currency) {
    return new Intl.NumberFormat("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(cents / 100);
  }
  return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(cents / 100);
}
