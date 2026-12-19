import { netWorthChange } from './history.mjs';
import { reviewSuggestionKey } from './rules.mjs';

const isPostedUsd = transaction => transaction && !transaction.pending && transaction.currency === 'USD' && Number.isSafeInteger(transaction.amount);
const add = (total, amount, label) => {
  const result = total + amount;
  if (!Number.isSafeInteger(result)) throw new RangeError(`${label} exceeds the safe integer-cent range.`);
  return result;
};
const monthKeyBefore = (month, offset = 1) => {
  const [year, number] = month.split('-').map(Number), date = new Date(Date.UTC(year, number - 1 - offset, 1));
  return `${String(date.getUTCFullYear()).padStart(4, '0')}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
};
export { monthKeyBefore };

export function spendingTrends({ summaries = [], month }) {
  const currentSummary = summaries.find(row => row.month === month);
  if (!currentSummary || currentSummary.transactionCount === 0) return [];
  const prior = summaries.filter(row => row.month < month && row.transactionCount > 0).slice(-3);
  if (prior.length < 3) return [];
  const trends = [];
  for (const [category, rawCurrent] of Object.entries(currentSummary.current?.categories || {})) {
    if (!Number.isSafeInteger(rawCurrent) || rawCurrent <= 0 || category === 'Income' || category === 'Transfers') continue;
    const priorValues = prior.map(row => row.current?.categories?.[category]).filter(Number.isSafeInteger);
    if (priorValues.length < 3) continue;
    const baseline = prior.reduce((sum, row) => add(sum, row.current.categories[category], 'Spending trend baseline'), 0);
    const average = Math.round(baseline / prior.length);
    if (average <= 0) continue;
    const difference = rawCurrent - average;
    if (Math.abs(difference) < Math.max(2000, Math.round(average * 0.1))) continue;
    const percent = Math.round(difference / average * 100);
    trends.push({
      category,
      current: rawCurrent,
      average,
      difference,
      percent,
      direction: difference > 0 ? 'higher' : 'lower',
      evidence: category + ' is ' + Math.abs(percent) + '% ' + (difference > 0 ? 'higher' : 'lower') + ' than the prior three-month average (' + prior[0].month + ' to ' + prior[prior.length - 1].month + ').'
    });
  }
  return trends.sort((a, b) => Math.abs(b.difference) - Math.abs(a.difference)).slice(0, 4);
}

export function detectRecurringCharges({ transactions = [], month, accounts = [], lookbackMonths = 6 } = {}) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(month || ''))) return [];
  const accountOwner = new Map((accounts || []).map(account => [account.id, account.profileId ?? null]));
  const cutoff = monthKeyBefore(month, lookbackMonths - 1) + '-01';
  const endMonth = month;
  const grouped = new Map();
  for (const transaction of transactions) {
    if (!isPostedUsd(transaction) || transaction.amount <= 0) continue;
    const date = String(transaction.date || ''), category = transaction.override || transaction.category;
    if (!/^\d{4}-\d{2}/.test(date) || date.slice(0, 7) < cutoff.slice(0, 7) || date.slice(0, 7) > endMonth) continue;
    if (category === 'Income' || category === 'Transfers') continue;
    const key = reviewSuggestionKey(transaction.merchant);
    if (!key) continue;
    const owner = transaction.profileId ?? accountOwner.get(transaction.accountId) ?? 'unassigned';
    const identity = owner + '\u0000' + key;
    let entry = grouped.get(identity);
    if (!entry) { entry = { merchant: String(transaction.merchant || '').trim(), owner, months: new Map() }; grouped.set(identity, entry); }
    const monthRow = entry.months.get(date.slice(0, 7)) || { count: 0, amount: 0, date };
    monthRow.count += 1;
    monthRow.amount = add(monthRow.amount, transaction.amount, 'Recurring charge total');
    if (date > monthRow.date) monthRow.date = date;
    entry.months.set(date.slice(0, 7), monthRow);
  }
  const results = [];
  for (const entry of grouped.values()) {
    const months = [...entry.months.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(-lookbackMonths);
    if (months.length < 3) continue;
    if (months.some(([, row]) => row.count !== 1)) continue;
    let gap = 1;
    for (let index = 1; index < months.length; index++) {
      const previous = months[index - 1][0], current = months[index][0];
      gap = Math.max(gap, Math.round((Date.parse(current + '-01T12:00:00Z') - Date.parse(previous + '-01T12:00:00Z')) / (30.4375 * 86_400_000)));
    }
    if (gap > 2) continue;
    const amounts = months.map(([, row]) => row.amount).filter(Number.isSafeInteger);
    if (amounts.length !== months.length) continue;
    const latest = amounts[amounts.length - 1], previous = amounts[amounts.length - 2];
    const baseValues = amounts.slice(0, -1);
    const baseAverage = Math.round(baseValues.reduce((sum, value) => sum + value, 0) / baseValues.length);
    const priorConsistent = baseValues.every(value => Math.abs(value - baseAverage) <= Math.max(100, Math.round(baseAverage * 0.05)));
    const latestConsistent = Math.abs(latest - baseAverage) <= Math.max(100, Math.round(baseAverage * 0.05));
    const stepChange = priorConsistent && !latestConsistent && latest <= baseAverage * 2;
    if (!priorConsistent || (!latestConsistent && !stepChange)) continue;
    const change = latest - previous, changePercent = previous > 0 ? Math.round(change / previous * 100) : 0;
    const latestMonth = months[months.length - 1][0];
    const evidence = 'Seen once per month in ' + months.length + ' of the last ' + lookbackMonths + ' months; latest ' + latestMonth + '.'
      + (stepChange && Math.abs(changePercent) >= 5 ? ' The latest charge is ' + Math.abs(changePercent) + '% ' + (change > 0 ? 'higher' : 'lower') + ' than the prior month.' : '');
    results.push({
      merchant: entry.merchant,
      owner: entry.owner,
      months: months.length,
      latestMonth,
      latestAmount: latest,
      previousAmount: previous,
      baseAmount: baseAverage,
      changeAmount: stepChange ? change : 0,
      changePercent: stepChange ? changePercent : 0,
      direction: stepChange ? (change > 0 ? 'increase' : 'decrease') : 'steady',
      evidence
    });
  }
  return results.sort((a, b) => (b.direction === 'steady' ? 0 : 1) - (a.direction === 'steady' ? 0 : 1) || b.latestAmount - a.latestAmount || a.merchant.localeCompare(b.merchant)).slice(0, 8);
}

export function dateAfterDays(fromDate, days) {
  const date = new Date(fromDate + 'T12:00:00Z');
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function cashFlowForecast({ startingCash = null, forecast = [], fromDate, partial = false } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(fromDate || ''))) return { available: false, reason: 'A reporting date is required.' };
  if (startingCash !== null && !Number.isSafeInteger(startingCash)) return { available: false, reason: 'A recorded cash balance is required.' };
  const windows = [7, 14, 30].map(days => {
    const toDate = dateAfterDays(fromDate, days);
    const rows = (forecast || []).filter(row => row && typeof row.dueDate === 'string' && row.dueDate >= fromDate && row.dueDate <= toDate);
    const expected = rows.filter(row => row.status === 'expected');
    const needsReview = rows.filter(row => row.status === 'needs-review');
    const expectedOutflow = expected.reduce((sum, row) => add(sum, row.amount, 'Forecast bill total'), 0);
    const needsReviewAmount = needsReview.reduce((sum, row) => add(sum, row.amount, 'Unreviewed bill total'), 0);
    return {
      days,
      toDate,
      expectedCount: expected.length,
      expectedOutflow,
      ...(startingCash === null ? { projectedCash: null } : { projectedCash: startingCash - expectedOutflow }),
      needsReviewCount: needsReview.length,
      needsReviewAmount
    };
  });
  return {
    available: true,
    fromDate,
    startingCash,
    startingCashUnavailable: startingCash === null,
    partial: partial === true,
    basis: 'Recorded included cash balances less bills currently marked expected; confirmed payments and bills needing review are excluded. Income not yet recorded is not projected.',
    windows
  };
}

export function financialProgress({ snapshots = [], goalSummary = null, actualNetCashFlow = null } = {}) {
  const change = netWorthChange(snapshots);
  const goals = Array.isArray(goalSummary?.goals) ? goalSummary.goals.filter(goal => !goal.archived && !goal.archivedAt) : [];
  const goalTarget = goals.reduce((sum, goal) => add(sum, Number.isSafeInteger(goal.target) ? goal.target : 0, 'Goal target total'), 0);
  const goalBacked = goals.reduce((sum, goal) => add(sum, Number.isSafeInteger(goal.backed) ? goal.backed : 0, 'Goal backed total'), 0);
  const goalShortfall = goals.reduce((sum, goal) => add(sum, Number.isSafeInteger(goal.shortfall) ? goal.shortfall : 0, 'Goal shortfall total'), 0);
  return {
    netWorthChange: change,
    goals: { count: goals.length, target: goalTarget, backed: goalBacked, shortfall: goalShortfall, progressPercent: goalTarget > 0 ? Math.min(100, Math.round(goalBacked / goalTarget * 100)) : null },
    actualNetCashFlow: Number.isSafeInteger(actualNetCashFlow) ? actualNetCashFlow : null
  };
}

export function buildLocalInsights(input = {}) {
  return {
    month: input.month || null,
    spendingTrends: spendingTrends({ summaries: input.summaries || [], month: input.month }),
    recurringCharges: detectRecurringCharges({ transactions: input.transactions || [], month: input.month, accounts: input.accounts || [] }),
    cashFlowForecast: cashFlowForecast({ startingCash: input.startingCash ?? null, forecast: input.forecast || [], fromDate: input.fromDate || '', partial: input.partial === true }),
    progress: financialProgress({ snapshots: input.snapshots || [], goalSummary: input.goalSummary || null, actualNetCashFlow: input.actualNetCashFlow ?? null })
  };
}
