const REPORTING_PROFILES = Object.freeze(['peter', 'maddie', 'joint', 'combined']);
const PROFILE_LABELS = Object.freeze({ peter: 'Peter', maddie: 'Maddie', joint: 'Joint' });

export const HISTORY_GROUPS = Object.freeze([
  { key: 'retirement', name: 'Retirement (IRA / 401k)' },
  { key: 'personal', name: 'Personal investments' },
  { key: 'emergency', name: 'Emergency fund' },
  { key: 'savings', name: 'Other savings' }
]);

export const HISTORY_LIMIT_DEFAULT = 1000;
export const HISTORY_LIMIT_MAX = 5000;
const validDateOnly = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value + 'T12:00:00Z')) && new Date(value + 'T12:00:00Z').toISOString().slice(0, 10) === value;

export function normalizeHistoryQuery(input = {}) {
  const viewProfile = input.viewProfile ?? 'combined';
  if (!REPORTING_PROFILES.includes(viewProfile)) throw new TypeError('Choose Combined Budget, Peter, Maddie, or Joint for balance history.');
  const from = input.from ?? '', to = input.to ?? '';
  if ((from && !validDateOnly(from)) || (to && !validDateOnly(to))) throw new TypeError('Choose valid balance history dates in YYYY-MM-DD format.');
  if (from && to && from > to) throw new TypeError('History start date must be on or before the end date.');
  const rawLimit = input.limit === undefined || input.limit === null ? HISTORY_LIMIT_DEFAULT : Number(input.limit);
  if (!Number.isSafeInteger(rawLimit) || rawLimit < 1 || rawLimit > HISTORY_LIMIT_MAX) throw new TypeError(`Choose a balance history limit from 1 to ${HISTORY_LIMIT_MAX}.`);
  return { viewProfile, from, to, limit: rawLimit };
}

export function historyAccountGroup(account) {
  const type = String(account?.type || '').toLowerCase(), subtype = String(account?.subtype || '').toLowerCase();
  const investment = ['investment', 'retirement', 'hsa'].includes(type) || ['401k', 'ira', 'brokerage', 'roth'].includes(subtype);
  if (investment) return (type === 'retirement' || ['401k', 'ira', 'roth'].includes(subtype)) ? 'retirement' : 'personal';
  const cash = type === 'depository' || (['asset', 'other'].includes(type) && subtype === 'cash');
  if (cash && subtype === 'savings') return /emergency/i.test(String(account?.name || '')) ? 'emergency' : 'savings';
  return null;
}

export function filterHistorySnapshots(snapshots = [], range = 'all', today = '') {
  const rows = (Array.isArray(snapshots) ? snapshots : []).filter(row => row && typeof row.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.date)).slice().sort((a, b) => a.date.localeCompare(b.date));
  const months = { '3m': 3, '6m': 6, '1y': 12 }[range];
  if (!rows.length || !months) return rows;
  const reference = validDateOnly(today) ? today : rows[rows.length - 1].date;
  const cutoffDate = new Date(reference + 'T12:00:00Z');
  cutoffDate.setUTCMonth(cutoffDate.getUTCMonth() - months);
  const cutoff = cutoffDate.toISOString().slice(0, 10);
  return rows.filter(row => row.date >= cutoff);
}

function safeAmount(value) { return Number.isSafeInteger(value) ? value : null; }
function sumSafeCents(rows) {
  let total = 0;
  for (const row of rows) {
    const value = safeAmount(row?.amount);
    if (value === null) return null;
    total += value;
    if (!Number.isSafeInteger(total)) return null;
  }
  return total;
}
function snapshotCoverage(snapshot) {
  const coverage = snapshot?.coverage || {};
  const incomplete = snapshot?.incomplete === true || !Array.isArray(snapshot?.accounts)
    || (coverage.unknownBalanceAccounts || 0) > 0 || (coverage.nonUsdAccounts || 0) > 0
    || (coverage.missingPropertyValuations || 0) > 0 || (coverage.incompletePropertyDebt || 0) > 0
    || (coverage.missingMortgageBalances || 0) > 0;
  const label = !Array.isArray(snapshot?.accounts) ? 'Totals only; account detail unavailable'
    : incomplete ? 'Partial coverage' : 'Complete coverage';
  return { incomplete, label };
}

export function netWorthHistorySeries(snapshots = []) {
  const points = (Array.isArray(snapshots) ? snapshots : [])
    .filter(snapshot => snapshot && typeof snapshot.date === 'string')
    .slice().sort((a, b) => a.date.localeCompare(b.date))
    .map(snapshot => {
      const value = safeAmount(snapshot.totals?.netWorth), coverage = snapshotCoverage(snapshot);
      return { date: snapshot.date, value, ...(value === null ? { unavailable: true } : {}), partial: coverage.incomplete, coverageLabel: coverage.label };
    });
  return [{ key: 'netWorth', name: 'Net worth', points }];
}

export function historyGroupSeries(snapshots = []) {
  const usable = (Array.isArray(snapshots) ? snapshots : [])
    .filter(snapshot => snapshot && typeof snapshot.date === 'string')
    .slice().sort((a, b) => a.date.localeCompare(b.date));
  return HISTORY_GROUPS.map(({ key, name }) => {
    const points = usable.map(snapshot => {
      if (!Array.isArray(snapshot.accounts)) return { date: snapshot.date, value: null, unavailable: true, reason: 'Account detail unavailable in this snapshot' };
      const rows = snapshot.accounts.filter(account => historyAccountGroup(account) === key);
      if (!rows.length) return { date: snapshot.date, value: null, unavailable: true, reason: 'No account in this group was observed' };
      const included = rows.filter(account => account.included !== false && !account.reason);
      const missing = included.filter(account => !Number.isSafeInteger(account.amount));
      const unknownExcluded = rows.filter(account => account.included === false || account.reason).filter(account => !['archived', 'excluded from reports', 'included with linked mortgage'].includes(account.reason || ''));
      if (missing.length || unknownExcluded.length) {
        const reasons = [...missing.map(() => 'Unavailable balance'), ...unknownExcluded.map(account => account.reason || 'Unavailable balance')];
        return { date: snapshot.date, value: null, unavailable: true, partial: true, reason: [...new Set(reasons)].join(', ') };
      }
      if (!included.length) return { date: snapshot.date, value: null, unavailable: true, reason: 'No included account in this group was observed' };
      const value = sumSafeCents(included);
      return value === null ? { date: snapshot.date, value: null, unavailable: true, partial: true, reason: 'Balance exceeds the safe integer-cent range' } : { date: snapshot.date, value };
    });
    return { key, name, points };
  }).filter(series => series.points.some(point => Number.isFinite(point.value)));
}

export function accountHistorySeries(snapshots = []) {
  const usable = (Array.isArray(snapshots) ? snapshots : [])
    .filter(snapshot => snapshot && typeof snapshot.date === 'string')
    .slice().sort((a, b) => a.date.localeCompare(b.date));
  const accounts = new Map();
  for (const snapshot of usable) {
    if (!Array.isArray(snapshot.accounts)) continue;
    for (const account of snapshot.accounts) {
      if (!account || !account.id) continue;
      if (!accounts.has(account.id)) accounts.set(account.id, { key: account.id, name: account.name || 'Account', points: [] });
      const entry = accounts.get(account.id);
      if (account.name) entry.name = account.name;
      if (account.included === false || account.reason) entry.points.push({ date: snapshot.date, value: null, unavailable: true, reason: account.reason || 'Excluded from reporting' });
      else if (Number.isSafeInteger(account.amount)) entry.points.push({ date: snapshot.date, value: account.amount });
      else entry.points.push({ date: snapshot.date, value: null, unavailable: true, reason: 'Unknown balance' });
    }
  }
  return [...accounts.values()].map(entry => {
    const byDate = new Map(entry.points.map(point => [point.date, point]));
    return {
      ...entry,
      points: usable.map(snapshot => byDate.get(snapshot.date) || {
        date: snapshot.date,
        value: null,
        unavailable: true,
        reason: Array.isArray(snapshot.accounts) ? 'Account not observed' : 'Account detail unavailable in this snapshot'
      })
    };
  });
}

export function latestHistoryObservation(snapshots = []) {
  const rows = (Array.isArray(snapshots) ? snapshots : []).filter(row => row && typeof row.date === 'string').slice().sort((a, b) => a.date.localeCompare(b.date));
  const latest = rows.at(-1);
  if (!latest) return { date: null, snapshot: null, coverage: null, partial: false };
  const coverage = snapshotCoverage(latest);
  return { date: latest.date, snapshot: latest, coverage, partial: coverage.incomplete };
}

export function netWorthChange(snapshots = []) {
  const points = netWorthHistorySeries(snapshots)[0].points.filter(point => Number.isFinite(point.value));
  if (points.length < 2) return null;
  const first = points[0], latest = points[points.length - 1];
  if (first.date === latest.date) return null;
  const change = latest.value - first.value;
  if (!Number.isSafeInteger(change)) return null;
  return { fromDate: first.date, toDate: latest.date, fromValue: first.value, toValue: latest.value, change, observations: points.length, partial: first.partial || latest.partial };
}

export function profileLabel(profileId) { return PROFILE_LABELS[profileId] || (profileId === 'combined' ? 'Household' : 'Unassigned'); }
