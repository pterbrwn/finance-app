import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
globalThis.crypto ||= webcrypto;
import { normalizeHistoryQuery, filterHistorySnapshots, historyGroupSeries, netWorthHistorySeries, accountHistorySeries, netWorthChange } from '../shared/history.mjs';
import { spendingTrends, detectRecurringCharges, cashFlowForecast, financialProgress, buildLocalInsights, monthKeyBefore } from '../shared/insights.mjs';
import worker from '../dist/server/index.js';
import { createStateRepository } from '../server/repository.mjs';

assert.equal(monthKeyBefore('2026-01', 1), '2025-12');
assert.deepEqual(normalizeHistoryQuery({ viewProfile: 'peter', from: '2026-01-01', to: '2026-01-31', limit: '2' }), { viewProfile: 'peter', from: '2026-01-01', to: '2026-01-31', limit: 2 });
assert.equal(normalizeHistoryQuery({ limit: undefined }).limit, 1000);
assert.throws(() => normalizeHistoryQuery({ from: '2026-02-30' }), /valid balance history dates/);
assert.throws(() => normalizeHistoryQuery({ from: '2026-02-02', to: '2026-02-01' }), /on or before/);
assert.throws(() => normalizeHistoryQuery({ limit: 5001 }), /limit/);
assert.throws(() => normalizeHistoryQuery({ viewProfile: 'unknown' }), /Combined Budget/);

const snapshots = [
  { id: 'legacy', date: '2026-01-01', totals: { netWorth: 100000 }, incomplete: false },
  { id: 's2', date: '2026-01-02', totals: { netWorth: 90000 }, incomplete: true, coverage: { unknownBalanceAccounts: 1 }, accounts: [
    { id: 'cash', name: 'Checking', type: 'depository', subtype: 'checking', amount: 90000, currency: 'USD', included: true },
    { id: 'emergency', name: 'Emergency Fund', type: 'depository', subtype: 'savings', amount: null, currency: 'USD', included: false, reason: 'unknown balance' }
  ] },
  { id: 's3', date: '2026-01-03', totals: { netWorth: 115000 }, incomplete: false, coverage: {}, accounts: [
    { id: 'cash', name: 'Checking', type: 'depository', subtype: 'checking', amount: 115000, currency: 'USD', included: true },
    { id: 'old', name: 'Old savings', type: 'depository', subtype: 'savings', amount: 50000, currency: 'USD', included: false, reason: 'archived' }
  ] },
  { id: 's4', date: '2026-01-04', totals: { netWorth: 115000 }, incomplete: false, coverage: {}, accounts: [
    { id: 'cash', name: 'Checking', type: 'depository', subtype: 'checking', amount: 115000, currency: 'USD', included: true },
    { id: 'zero', name: 'Personal brokerage', type: 'investment', subtype: 'brokerage', amount: 0, currency: 'USD', included: true }
  ] },
  { id: 's5', date: '2026-01-05', totals: { netWorth: 165000 }, incomplete: false, coverage: {}, accounts: [
    { id: 'cash', name: 'Checking', type: 'depository', subtype: 'checking', amount: 115000, currency: 'USD', included: true },
    { id: 'emergency', name: 'Emergency Fund', type: 'depository', subtype: 'savings', amount: 50000, currency: 'USD', included: true }
  ] }
];
const groups = historyGroupSeries(snapshots);
const emergency = groups.find(series => series.key === 'emergency');
assert.ok(emergency, 'emergency series retains unavailable historical dates as gaps once observed');
assert.equal(emergency.points[0].value, null);
assert.match(emergency.points[0].reason, /Account detail unavailable/);
assert.equal(emergency.points.find(point => point.date === '2026-01-05').value, 50000);
assert.equal(emergency.points.find(point => point.date === '2026-01-02').partial, true, 'an unknown excluded balance leaves a gap instead of zero');
assert.equal(emergency.points.find(point => point.date === '2026-01-03').value, null, 'a missing group observation is unavailable rather than zero');
const personal = groups.find(series => series.key === 'personal');
assert.ok(personal, 'a genuine zero-only balance group remains in history');
assert.equal(personal.points.find(point => point.date === '2026-01-04').value, 0);
const net = netWorthHistorySeries(snapshots)[0].points;
assert.equal(net[0].coverageLabel, 'Totals only; account detail unavailable');
assert.equal(net[0].partial, true);
assert.equal(net[1].partial, true, 'incomplete snapshots remain labeled partial');
assert.equal(net[2].partial, false);
assert.equal(netWorthChange(snapshots).change, 65000);
const accountSeries = accountHistorySeries(snapshots);
assert.equal(accountSeries.find(item => item.key === 'cash').points.find(point => point.date === '2026-01-02').value, 90000);
assert.equal(accountSeries.find(item => item.key === 'cash').points.length, 5, 'account histories keep every captured date including unavailable legacy detail');assert.equal(accountSeries.find(item => item.key === 'cash').points[0].value, null, 'a legacy totals-only snapshot leaves a gap in account history');
assert.equal(filterHistorySnapshots(snapshots, '3m', '2026-01-05').length, 5);

const summaries = [
  { month: '2026-09', transactionCount: 5, current: { categories: { Groceries: 40000, Dining: 10000 } } },
  { month: '2026-10', transactionCount: 5, current: { categories: { Groceries: 42000, Dining: 10000 } } },
  { month: '2026-11', transactionCount: 5, current: { categories: { Groceries: 38000, Dining: 12000 } } },
  { month: '2026-12', transactionCount: 5, current: { categories: { Groceries: 48000, Dining: 15000 } } }
];
const trends = spendingTrends({ summaries, month: '2026-12' });
assert.equal(trends.find(row => row.category === 'Groceries').average, 40000);
assert.equal(trends.find(row => row.category === 'Groceries').direction, 'higher');
assert.ok(!trends.find(row => row.category === 'Dining') || Math.abs(trends.find(row => row.category === 'Dining').difference) >= 2000, 'small changes are not promoted as insights');
assert.deepEqual(spendingTrends({ summaries: summaries.slice(2), month: '2026-12' }), [], 'fewer than three prior observed months suppress trend claims');

const recurringTransactions = [];
for (const [month, amount] of [['2026-09', 1399], ['2026-10', 1399], ['2026-11', 1399], ['2026-12', 1599]]) recurringTransactions.push({ id: 'sub-' + month, date: month + '-08', merchant: 'Streaming Service', amount, category: 'Entertainment', currency: 'USD', pending: false });
recurringTransactions.push({ id: 'variable-1', date: '2026-09-03', merchant: 'Variable Store', amount: 1000, category: 'Shopping', currency: 'USD', pending: false }, { id: 'variable-2', date: '2026-10-03', merchant: 'Variable Store', amount: 4000, category: 'Shopping', currency: 'USD', pending: false }, { id: 'variable-3', date: '2026-11-03', merchant: 'Variable Store', amount: 9000, category: 'Shopping', currency: 'USD', pending: false });
const recurring = detectRecurringCharges({ transactions: recurringTransactions, month: '2026-12' });
assert.equal(recurring.length, 1);
assert.equal(recurring[0].merchant, 'Streaming Service');
assert.equal(recurring[0].direction, 'increase');
assert.equal(recurring[0].latestAmount, 1599);
assert.equal(recurring[0].previousAmount, 1399);
assert.match(recurring[0].evidence, /Seen once per month in 4/);
assert.deepEqual(detectRecurringCharges({ transactions: recurringTransactions.filter(row => !['sub-2026-09', 'sub-2026-10'].includes(row.id)), month: '2026-12' }), [], 'fewer than three observed months do not establish a recurring charge');

const forecastRows = [
  { name: 'Rent', dueDate: '2026-12-05', amount: 100000, status: 'expected' },
  { name: 'Phone', dueDate: '2026-12-20', amount: 5000, status: 'expected' },
  { name: 'Unknown', dueDate: '2026-12-10', amount: 8000, status: 'needs-review' },
  { name: 'Paid', dueDate: '2026-12-03', amount: 2000, status: 'user-confirmed' }
];
const forecast = cashFlowForecast({ startingCash: 50000, forecast: forecastRows, fromDate: '2026-12-01', partial: true });
assert.equal(forecast.windows.find(row => row.days === 7).projectedCash, -50000);
assert.equal(forecast.windows.find(row => row.days === 30).projectedCash, -55000);
assert.equal(forecast.windows.find(row => row.days === 30).expectedOutflow, 105000);
assert.equal(forecast.windows.find(row => row.days === 30).needsReviewCount, 1);
assert.equal(forecast.windows.find(row => row.days === 30).needsReviewAmount, 8000);
const unknownStarting = cashFlowForecast({ startingCash: null, forecast: forecastRows, fromDate: '2026-12-01' });
assert.equal(unknownStarting.windows[0].projectedCash, null, 'unknown starting cash never becomes zero');
assert.equal(financialProgress({ snapshots, goalSummary: { goals: [{ target: 100000, backed: 25000, shortfall: 75000 }, { target: 50000, backed: 10000, shortfall: 40000, archived: true }] }, actualNetCashFlow: 1200 }).goals.target, 100000, 'archived goals are excluded from progress totals');
assert.equal(buildLocalInsights({ month: '2026-12', summaries, transactions: recurringTransactions, accounts: [], startingCash: 50000, forecast: forecastRows, fromDate: '2026-12-01', snapshots }).recurringCharges.length, 1);

class Bucket {
  value = JSON.stringify({ version: 1, owner: 'synthetic-owner', revision: 1, items: [], accounts: [{ id: 'cash', name: 'Checking', type: 'depository', subtype: 'checking', balance: 50000, currency: 'USD', profileId: 'peter' }], transactions: recurringTransactions.map(row => ({ ...row, accountId: 'cash', profileId: 'peter' })), holdings: [], budgets: {}, categoryCatalog: [], goalSummary: null, commitments: [{ id: 'rent', name: 'Rent', amount: 100000, frequency: 'monthly', startDate: '2026-12-05', dayOfMonth: 5, dueMonth: 12, status: 'active', profileId: 'peter' }], commitmentMatches: [], balanceSheetSnapshots: snapshots.map(row => ({ ...row, viewProfile: 'peter' })), goalAllocations: [], budgetItemSettings: {}, monthlyBudgetOutlooks: {}, incomePlanTemplates: [], monthlyIncomePlans: {} });
  revision = 1;
  async get() { return { etag: String(this.revision), json: async () => JSON.parse(this.value) }; }
  async put(_key, value, { onlyIf }) { if (onlyIf.etagMatches !== String(this.revision)) return null; this.value = value; this.revision++; return { etag: String(this.revision) }; }
}
const bucket = new Bucket(), env = { BUCKET: bucket, LOCAL_ONLY: true };
const request = (path) => worker.fetch(new Request('https://ledger.test/api/' + path, { headers: { 'oai-authenticated-user-id': 'synthetic-owner' } }), env);
const limitedHistory = await request('balance-history?profile=peter&limit=2');
assert.equal(limitedHistory.status, 200);
const historyBody = await limitedHistory.json();
assert.equal(historyBody.snapshots.length, 2);
assert.equal(historyBody.truncated, true);
assert.deepEqual(historyBody.snapshots.map(row => row.date), ['2026-01-04', '2026-01-05'], 'bounded history returns the newest rows in ascending order');
assert.equal((await request('balance-history?limit=0')).status, 400);
assert.equal((await request('balance-history?limit=5001')).status, 400);
assert.equal((await request('balance-history?from=2026-02-02&to=2026-02-01')).status, 400);
const insightsResponse = await request('insights?month=2026-12&profile=peter');
assert.equal(insightsResponse.status, 200, await insightsResponse.clone().text());
const insights = await insightsResponse.json();
assert.equal(insights.viewProfile, 'peter');
assert.equal(insights.recurringCharges[0].merchant, 'Streaming Service');
assert.equal(insights.cashFlowForecast.windows.find(row => row.days === 30).expectedOutflow, 100000);
assert.equal(insights.progress.netWorthChange.change, 65000);
assert.ok(Array.isArray(insights.spendingTrends));
const targetRequest=(body)=>worker.fetch(new Request('https://ledger.test/api/portfolio-targets',{method:'POST',headers:{'Content-Type':'application/json','oai-authenticated-user-id':'synthetic-owner'},body:JSON.stringify(body)}),env);
const savedTargets=await targetRequest({viewProfile:'peter',targets:{retirement:60,personal:20,emergency:10,savings:10},revision:1});
assert.equal(savedTargets.status,200,await savedTargets.clone().text());
const savedTargetsBody=await savedTargets.json();assert.equal(savedTargetsBody.revision,2);assert.deepEqual(savedTargetsBody.targets,{retirement:60,personal:20,emergency:10,savings:10});
const targetState=await(await request('state')).json();assert.deepEqual(targetState.portfolioTargets.peter,{retirement:60,personal:20,emergency:10,savings:10});
assert.equal((await targetRequest({viewProfile:'peter',targets:{retirement:60,personal:20,emergency:10,savings:20},revision:2})).status,400,'target allocation must total 100%');
assert.equal((await targetRequest({viewProfile:'peter',targets:{retirement:50,personal:50,emergency:0,savings:0},revision:1})).status,409,'target allocation checks the saved revision');
assert.equal((await targetRequest({viewProfile:'peter',targets:null,revision:2})).status,200);assert.equal((await(await request('state')).json()).portfolioTargets.peter,undefined,'target allocation can be cleared');

console.log('History, local insight, forecast, bounded API, and unknown-data checks passed.');
