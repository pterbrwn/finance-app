// The loopback-only Node server supplies the local owner's identity.
import { CATEGORIES, transactionMatchesCategory, isTransactionCategory, isInvestmentAllocation } from '../shared/categories.mjs';
import { budgetMonthKey, resolveBudget, resolveIncomePlan, validMonth } from '../shared/budgets.mjs';
import { canonicalOperationPayload, operationPayloadDigest } from '../shared/operation-identity.mjs';
import { monthlyBudgetAmount, validateBudgetSchedule } from '../shared/budget-frequency.mjs';
import { reportingDate } from '../shared/dates.mjs';
import { cents } from '../shared/money.mjs';
import { accountRecord, investmentHoldings, providerAccountKey } from '../shared/investments.mjs';
import { addSafeCents, categoryFor, fromPlaid, hasLowConfidence, totals } from '../shared/reporting.mjs';
import { applyChanges, applySyncPages } from '../shared/reconciliation.mjs';
import { applyCategoryRules, matchingCategoryRules, refreshReviewFlags, markTransactionsReviewed, reconcileTransactionAutomation, seedDefaultCategoryRules, categoryRuleScore, needsReviewTransaction, reviewReasonLabel, buildReviewSuggestions, summarizeReviewGroups } from '../shared/rules.mjs';
import { eligibleCashAccounts, summarizeGoals } from '../shared/goals.mjs';
import { amortizeFixedRate, compareAmortization, summarizeProperties } from '../shared/mortgages.mjs';
import { calculateHomeScenario, SCENARIO_CALCULATION_VERSION, validateScenarioInput } from '../shared/scenarios.mjs';
import { makeBalanceSheetSnapshot, summarizeBalanceSheet } from '../shared/net-worth.mjs';
import { normalizeHistoryQuery } from '../shared/history.mjs';
import { buildLocalInsights, monthKeyBefore } from '../shared/insights.mjs';
import { calculateStatementReconciliation, statementTransactionFingerprint } from '../shared/statement-reconciliation.mjs';
import { validateTransactionSplit, transactionReportingRows } from '../shared/transaction-splits.mjs';
import { normalizeProfileId, effectiveTransactionProfile } from '../shared/profiles.mjs';
import { budgetRecordProjectionsForProfile } from '../shared/budget-records.mjs';
import { commitmentForecast, confirmCommitmentMatch, enumerateCommitmentDates, validateCommitment } from '../shared/commitments.mjs';
import { BUILD_ID, UI_ASSETS } from './generated.mjs';
import { repositoryFor } from '../server/repository.mjs';
import { handleBudgetMutationRoute, handleBudgetSummaryRoute } from './budget-routes.mjs';

export { categoryFor, fromPlaid, totals, applyChanges, applySyncPages, investmentHoldings, eligibleCashAccounts, summarizeGoals, amortizeFixedRate, compareAmortization, summarizeProperties, calculateHomeScenario, validateScenarioInput, summarizeBalanceSheet, makeBalanceSheetSnapshot, budgetActuals, budgetRollovers };
export { canonicalOperationPayload, operationPayloadDigest };

const normalizeCategory = value => String(value || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US');
const validDateOnly = value => typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value+'T12:00:00Z').toISOString().slice(0,10)===value;
const systemCategories = CATEGORIES.map((name,index) => ({ id: 'system:'+name.toLowerCase().replace(/[^a-z0-9]+/g,'-'), name, normalizedName: normalizeCategory(name), kind: name === 'Income' ? 'income' : name === 'Transfers' ? 'transfer' : 'expense', system: true, order: index, archivedAt: null }));
function categoryCatalog(state) {
  const legacy = (state.customCategories || []).map((value,index) => typeof value === 'string' ? { id:'legacy:'+encodeURIComponent(normalizeCategory(value)), name:value, normalizedName:normalizeCategory(value), kind:'expense', system:false, order:CATEGORIES.length+index, archivedAt:null } : value);
  const known = new Set((state.categoryRecords || []).map(category => category.id));
  const customs = [...(state.categoryRecords || []), ...legacy.filter(category => !known.has(category.id) && !(state.categoryRecords || []).some(existing => existing.normalizedName === category.normalizedName))];
  return [...systemCategories, ...customs].sort((a,b) => a.order-b.order || a.name.localeCompare(b.name));
}
const categories = state => categoryCatalog(state).filter(category => !category.archivedAt).map(category => category.name);
function categoryRuleCategory(state, input) {
  return categoryCatalog(state).find(category => category.id === input?.categoryId && !category.archivedAt) || categoryCatalog(state).find(category => category.name === input?.category && !category.archivedAt);
}
function normalizeCategoryRule(state, input = {}, existing = null) {
  const merchant = typeof input.merchant === 'string' ? input.merchant.normalize('NFKC').trim().replace(/\s+/g, ' ') : '';
  const counterparty = typeof input.counterparty === 'string' ? input.counterparty.normalize('NFKC').trim().replace(/\s+/g, ' ') : '';
  if (!merchant && !counterparty) throw apiError('Add merchant or counterparty text for this rule to match.');
  if (merchant.length > 200 || counterparty.length > 200) throw apiError('Rule text must be 200 characters or fewer.');
  const accountId = typeof input.accountId === 'string' && input.accountId ? input.accountId : null;
  if (accountId && !(state.accounts || []).some(account => account.id === accountId)) throw apiError('Choose one of your accounts for this rule.');
  let amount = null;
  if (input.amount !== undefined && input.amount !== null) {
    if (!Number.isSafeInteger(input.amount) || input.amount === 0) throw apiError('Rule amounts must be a non-zero whole number of cents.');
    amount = input.amount;
  }
  let monthFrom = null;
  if (input.monthFrom !== undefined && input.monthFrom !== null) {
    if (typeof input.monthFrom !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(input.monthFrom)) throw apiError('Rule monthFrom must be YYYY-MM.');
    monthFrom = input.monthFrom;
  }
  let monthTo = null;
  if (input.monthTo !== undefined && input.monthTo !== null) {
    if (typeof input.monthTo !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(input.monthTo)) throw apiError('Rule monthTo must be YYYY-MM.');
    monthTo = input.monthTo;
  }
  if (monthFrom && monthTo && monthFrom > monthTo) throw apiError('Rule monthFrom must be on or before monthTo.');
  let sources = null;
  if (input.sources !== undefined && input.sources !== null) {
    if (!Array.isArray(input.sources) || input.sources.some(s => typeof s !== 'string' || !s.trim())) throw apiError('Rule sources must be an array of source strings.');
    const cleaned = [...new Set(input.sources.map(s => s.trim()))];
    if (cleaned.length > 10) throw apiError('A rule can filter on at most 10 sources.');
    sources = cleaned.length ? cleaned : null;
  }
  const category = categoryRuleCategory(state, input);
  if (!category || !isTransactionCategory(category, state.budgetItemSettings)) throw apiError('Choose a valid transaction category for this rule.');
  const requestedProfile = input.profileId === undefined ? (existing?.profileId ?? null) : input.profileId;
  if (requestedProfile !== null && requestedProfile !== '' && !['peter','maddie','joint'].includes(requestedProfile)) throw apiError('Choose Household, Peter, Maddie, or Joint for this rule scope.');
  const profileId = category.system ? (requestedProfile || null) : (category.profileId || 'peter');
  return { merchant, counterparty, accountId, amount, category: category.name, categoryId: category.id, profileId,
    monthFrom, monthTo, sources,
    ...(existing ? { id: existing.id, createdAt: existing.createdAt } : {}) };
}
function ruleOwner(state, transaction) {
  return transaction?.profileId ?? (state.accounts || []).find(account => account.id === transaction?.accountId)?.profileId ?? null;
}
function seedRules(state) {
  return seedDefaultCategoryRules(state, categoryCatalog(state));
}
function categoryRulesForState(state) {
  return [...(state.categoryRules || [])].sort((left, right) => Number(left.enabled === false) - Number(right.enabled === false)
    || categoryRuleScore(right) - categoryRuleScore(left)
    || String(left.createdAt || '').localeCompare(String(right.createdAt || ''))
    || String(left.id || '').localeCompare(String(right.id || '')));
}
function previewCategoryRuleChanges(state, candidate = null) {
  state = structuredClone(state);
  seedRules(state);
  const rules = [...(state.categoryRules || [])];
  if (candidate) {
    const index = candidate.id ? rules.findIndex(rule => rule.id === candidate.id) : -1;
    if (index >= 0) rules[index] = { ...rules[index], ...candidate, enabled: candidate.enabled !== false };
    else rules.push({ ...candidate, id: candidate.id || 'preview', enabled: candidate.enabled !== false });
  }
  const enabled = rules.filter(rule => rule.enabled !== false);
  const changes = [];
  for (const transaction of state.transactions || []) {
    if (Number.isSafeInteger(transaction.categoryEditVersion) && transaction.categoryEditVersion > 0) continue;
    const owner = ruleOwner(state, transaction);
    const match = matchingCategoryRules(transaction, enabled).find(rule => !rule.profileId || rule.profileId === owner) || null;
    const beforeOverride = transaction.override ?? null, beforeOverrideCategoryId = transaction.overrideCategoryId ?? null, beforeRuleId = transaction.ruleId ?? null;
    if (match) {
      if (beforeOverride === match.category && beforeOverrideCategoryId === match.categoryId && beforeRuleId === match.id) continue;
      changes.push({ id: transaction.id, date: transaction.date, merchant: transaction.merchant, amount: transaction.amount, from: beforeOverride || transaction.category || null, to: match.category, ruleId: match.id === 'preview' ? null : match.id });
    } else if (beforeRuleId) {
      changes.push({ id: transaction.id, date: transaction.date, merchant: transaction.merchant, amount: transaction.amount, from: beforeOverride || transaction.category || null, to: transaction.category ?? null, ruleId: null, cleared: true });
    }
  }
  return changes;
}
function replaceProviderAccounts(state,itemId,accounts){
  const existing=state.accounts.filter(a=>a.itemId===itemId),previous=new Map(existing.map(a=>[a.providerAccountId||a.id,a]));
  const providerToLocal=new Map(),nextAccounts=accounts.map(raw=>{const next=accountRecord(raw,itemId),old=previous.get(raw.account_id);if(old){next.id=old.id;next.includeInReporting=old.includeInReporting;next.archivedAt=old.archivedAt;if(old.profileId!==undefined)next.profileId=old.profileId;if(old.profileEditVersion!==undefined)next.profileEditVersion=old.profileEditVersion;if(old.profileAttributionHistory!==undefined)next.profileAttributionHistory=old.profileAttributionHistory;}providerToLocal.set(next.id===providerAccountKey(itemId,raw.account_id)?next.id:providerAccountKey(itemId,raw.account_id),next.id);return next;});
  state.accounts=state.accounts.filter(a=>a.itemId!==itemId).concat(nextAccounts);
  return providerToLocal;
}
function remapProviderAccountReferences(state,itemId,providerToLocal){
  for(const transaction of state.transactions)if(transaction.itemId===itemId&&providerToLocal.has(transaction.accountId))transaction.accountId=providerToLocal.get(transaction.accountId);
  for(const holding of state.holdings||[])if(holding.itemId===itemId&&providerToLocal.has(holding.accountId))holding.accountId=providerToLocal.get(holding.accountId);
}
const apiError = (message, status = 400) => Object.assign(new Error(message), { status });
function response(data, status = 200) { return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } }); }
function ready(env) { return !env.LOCAL_ONLY && !!(env.PLAID_CLIENT_ID && env.PLAID_SECRET && env.TOKEN_ENCRYPTION_KEY && ['sandbox', 'production'].includes(env.PLAID_ENV)); }
function monthInReportingZone(date = new Date()) { const parts = new Intl.DateTimeFormat('en-US',{timeZone:'America/Chicago',year:'numeric',month:'2-digit'}).formatToParts(date); return `${parts.find(p=>p.type==='year').value}-${parts.find(p=>p.type==='month').value}`; }
function reimbursementReview(state,link){
  if(link.status==='unlinked')return'unlinked';
  const refund=(state.transactions||[]).find(row=>row.id===link.transactionId),purchase=(state.transactions||[]).find(row=>row.id===link.reimbursesTransactionId);
  if(!refund||!purchase||refund.pending||purchase.pending||refund.amount>=0||purchase.amount<=0||refund.currency!=='USD'||purchase.currency!=='USD'||!link.observedRefund||!link.observedPurchase)return'needs-review';
  for(const [transaction,observed] of [[refund,link.observedRefund],[purchase,link.observedPurchase]])if(transaction.amount!==observed.amount||transaction.date!==observed.date||transaction.accountId!==observed.accountId||transaction.currency!==observed.currency)return'needs-review';
  return link.amount<=Math.min(-refund.amount,purchase.amount)?'user-confirmed':'needs-review';
}
function dateInReportingZone(date = new Date()) { return reportingDate(date); }
function budgetTemplates(state) {
  const templates = [...(Array.isArray(state.budgetTemplates) ? state.budgetTemplates : [])];
  const effectiveFrom = state.budgetHistoryUnavailableBefore || monthInReportingZone();
  for (const [name,amount] of Object.entries(state._budgetProfileId&&state._budgetProfileId!=='peter'?{}:state.budgets || {})) {
    const category = categoryCatalog(state).find(c=>c.name===name&&c.kind==='expense');
    if (category && !templates.some(entry=>entry.categoryId===category.id)) templates.push({ categoryId:category.id, amount, effectiveFrom });
  }
  return templates;
}
async function readState(env) {
  const repository=repositoryFor(env);
  return { ...await repository.read(), storageSchemaVersion:repository.schemaVersion };
}
function requestedViewProfile(url){try{return normalizeProfileId(url.searchParams.get('profile')||'combined',{allowCombined:true});}catch{throw apiError('Choose Combined Budget, Peter, Maddie, or Joint.');}}
function hasHouseholdAccess(state,user,env){return !state.owner||state.owner===user||(env.HOUSEHOLD_ACTOR_IDS||[]).includes(user);}
function stateForProfile(state,viewProfile){
  if(viewProfile==='combined'){const{profilePlanState,...combined}=state;combined.balanceSheetSnapshots=(state.balanceSheetSnapshots||[]).filter(snapshot=>(snapshot.viewProfile||'combined')==='combined');combined.annualIncomeRecords=(state.annualIncomeRecords||[]).filter(row=>row.profileId==='combined');combined.annualGrossIncomeRecords=(state.annualGrossIncomeRecords||[]).filter(row=>row.profileId==='combined');return combined;}
  const accounts=state.accounts||[],transactions=state.transactions||[],goals=state.goals||[],properties=state.properties||[],mortgages=state.mortgages||[],commitments=state.commitments||[],ownerOf=row=>row?.profileId??accounts.find(account=>account.id===row?.accountId)?.profileId??null;
  const plan=budgetRecordProjectionsForProfile(state.budgetRecords||[],viewProfile),profilePlans=state.profilePlanState?.[viewProfile]||{};
  const allCategoryRecords=state.categoryRecords||[],visibleCategoryRecords=allCategoryRecords.filter(category=>(category.profileId||'peter')===viewProfile),knownCategoryNames=new Set(allCategoryRecords.map(category=>normalizeCategory(category.name))),visibleLegacyCategories=viewProfile==='peter'?(state.customCategories||[]).filter(name=>!knownCategoryNames.has(normalizeCategory(name))):[];
  const visibleCategoryIds=new Set([...systemCategories.map(category=>category.id),...visibleCategoryRecords.map(category=>category.id)]),visibleTransactions=transactions.filter(row=>ownerOf(row)===viewProfile),visibleTransactionIds=new Set(visibleTransactions.map(row=>row.id)),visibleGoals=goals.filter(row=>row.profileId===viewProfile),visibleGoalIds=new Set(visibleGoals.map(row=>row.id)),visibleProperties=properties.filter(row=>row.profileId===viewProfile),visiblePropertyIds=new Set(visibleProperties.map(row=>row.id)),visibleMortgages=mortgages.filter(row=>row.profileId===viewProfile||visiblePropertyIds.has(row.propertyId)),visibleMortgageIds=new Set(visibleMortgages.map(row=>row.id)),visibleCommitments=commitments.filter(row=>row.profileId===viewProfile),visibleCommitmentIds=new Set(visibleCommitments.map(row=>row.id)),visibleAccounts=accounts.filter(row=>row.profileId===viewProfile),visibleAccountIds=new Set(visibleAccounts.map(row=>row.id)),visibleItemIds=new Set(visibleAccounts.map(row=>row.itemId).filter(Boolean)),allocationOwner=allocation=>allocation.profileId??goals.find(goal=>goal.id===allocation.goalId)?.profileId??null,visibleAllocations=(state.goalAllocations||[]).filter(row=>allocationOwner(row)===viewProfile);
  const visibleSettings=Object.fromEntries(Object.entries(state.budgetItemSettings||{}).filter(([id])=>visibleCategoryIds.has(id)));
  const systemCategoryNames=new Set(systemCategories.map(category=>category.name)),scopedLegacyBudgets=viewProfile==='peter'?Object.fromEntries(Object.entries(state.budgets||{}).filter(([name])=>systemCategoryNames.has(name)||visibleLegacyCategories.includes(name))):{};
  const mixedInvestmentAccountIds=new Set();for(const holding of state.holdings||[]){const account=accounts.find(row=>row.id===holding.accountId);if(!account||!['investment','retirement','hsa'].includes(account.type))continue;const accountOwner=account.profileId||null,holdingOwner=holding.profileId||accountOwner;if(accountOwner&&holdingOwner&&accountOwner!==holdingOwner)mixedInvestmentAccountIds.add(account.id);}
  const investmentOwnershipIssues=[...mixedInvestmentAccountIds].flatMap(id=>{const account=accounts.find(row=>row.id===id),holdings=(state.holdings||[]).filter(row=>row.accountId===id),owners=new Set([account?.profileId,...holdings.map(row=>row.profileId||account?.profileId)].filter(Boolean));if(!owners.has(viewProfile))return[];const crossOwned=holdings.filter(row=>(row.profileId||account?.profileId)!==account?.profileId),positionValue=crossOwned.every(row=>row.currency==='USD'&&Number.isSafeInteger(row.value))?crossOwned.reduce((total,row)=>addSafeCents(total,row.value,'Cross-profile investment position total'),0):null;return[{accountId:id,accountName:account?.name||'Investment account',accountOwner:account?.profileId||null,accountValue:Number.isSafeInteger(account?.balance)&&account.currency==='USD'?account.balance:null,crossOwnedPositionValue:Number.isSafeInteger(positionValue)?positionValue:null,crossOwnedPositionCount:crossOwned.length}];});
  const selected={...state,...plan,...profilePlans,budgets:scopedLegacyBudgets,annualIncomeRecords:(state.annualIncomeRecords||[]).filter(row=>row.profileId===viewProfile),annualGrossIncomeRecords:(state.annualGrossIncomeRecords||[]).filter(row=>row.profileId===viewProfile),investmentOwnershipIssues,investmentOwnershipIncomplete:investmentOwnershipIssues.length>0,categoryRecords:visibleCategoryRecords,customCategories:visibleLegacyCategories,budgetItemSettings:visibleSettings,budgetCategoryIds:Object.fromEntries(Object.entries(state.budgetCategoryIds||{}).filter(([id])=>visibleCategoryIds.has(id))),items:(state.items||[]).filter(row=>visibleItemIds.has(row.id)),accounts:visibleAccounts,accountOwnershipBatches:(state.accountOwnershipBatches||[]).filter(row=>visibleAccountIds.has(row.accountId)),transactions:visibleTransactions,holdings:(state.holdings||[]).filter(row=>ownerOf(row)===viewProfile),goals:visibleGoals,goalAllocations:visibleAllocations,goalAllocationLedger:(state.goalAllocationLedger||[]).filter(row=>visibleGoalIds.has(row.goalId)),lastGoalAllocationUndo:(state.goalAllocationLedger||[]).slice().reverse().find(row=>visibleGoalIds.has(row.goalId)&&!row.undoneAt)||null,properties:visibleProperties,mortgages:visibleMortgages,balanceSheetSnapshots:(state.balanceSheetSnapshots||[]).filter(snapshot=>snapshot.viewProfile===viewProfile),commitments:visibleCommitments,commitmentMatches:(state.commitmentMatches||[]).filter(row=>visibleCommitmentIds.has(row.commitmentId)&&visibleTransactionIds.has(row.transactionId)),scenarios:(state.scenarios||[]).filter(row=>row.profileId===viewProfile),transactionSplits:(state.transactionSplits||[]).filter(row=>visibleTransactionIds.has(row.transactionId)),transactionSplitHistory:(state.transactionSplitHistory||[]).filter(row=>visibleTransactionIds.has(row.transactionId)),transactionReimbursements:(state.transactionReimbursements||[]).filter(row=>visibleTransactionIds.has(row.transactionId)&&visibleTransactionIds.has(row.reimbursesTransactionId)),categoryEditBatches:(state.categoryEditBatches||[]).filter(row=>(row.changes||[]).length>0&&(row.changes||[]).every(change=>visibleTransactionIds.has(change.id))),statementReconciliations:(state.statementReconciliations||[]).filter(row=>visibleAccountIds.has(row.accountId)),mortgageSnapshots:(state.mortgageSnapshots||[]).filter(row=>visibleMortgageIds.has(row.mortgageId)),budgetChangeHistory:(state.budgetChangeHistory||[]).filter(row=>(row.profileId||'peter')===viewProfile),importBatches:(state.importBatches||[]).filter(row=>{const ids=row.accountIds||[row.accountId];return ids.length>0&&ids.every(id=>visibleAccountIds.has(id));})};
  delete selected.profilePlanState;return selected;
}
function buildBalanceSnapshot(state,viewProfile,date,source='manual'){
  const scoped=stateForProfile(state,viewProfile),summary=summarizeBalanceSheet(scoped.accounts||[],scoped.items||[],summarizeProperties(scoped.properties||[],scoped.mortgages||[],scoped.accounts||[],scoped.items||[]),new Date());
  return{...makeBalanceSheetSnapshot(summary,date,{source}),viewProfile,...(viewProfile==='combined'?{}:{profileId:viewProfile}),attributionPolicy:'current-profile-ownership-v1'};
}
function appendDailyBalanceSnapshots(state,source='sync'){
  const date=dateInReportingZone(new Date());state.balanceSheetSnapshots||=[];const added=[];
  for(const viewProfile of ['combined','peter','maddie','joint']){
    if(state.balanceSheetSnapshots.some(row=>row.date===date&&(row.viewProfile||'combined')===viewProfile))continue;
    const scoped=stateForProfile(state,viewProfile);
    if(!(scoped.accounts||[]).some(account=>!account.archivedAt)&&!(scoped.properties||[]).length)continue;
    const snapshot=buildBalanceSnapshot(state,viewProfile,date,source);state.balanceSheetSnapshots.push(snapshot);added.push(snapshot);
  }
  return added;
}
function transactionOwner(state,transaction,accountOwnerOverride){
  if(transaction.profileId!==undefined&&transaction.profileId!==null)return transaction.profileId;
  const account=state.accounts.find(row=>row.id===transaction.accountId);
  return account&&Object.hasOwn(accountOwnerOverride||{},account.id)?accountOwnerOverride[account.id]??null:account?.profileId??null;
}
function transactionOwnershipConflicts(state,transaction,targetOwner,accountOwnerOverride,reassignedCommitmentIds=new Set()){
  const conflicts=[],owner=targetOwner??null,categoryId=transaction.overrideCategoryId||transaction.categoryId,category=categoryId?categoryCatalog(state).find(row=>row.id===categoryId):null;
  if(category&&!category.system&&(category.profileId||'peter')!==owner)conflicts.push(`Transaction “${transaction.merchant||transaction.id}” uses a custom category owned by another profile.`);
  for(const link of state.transactionReimbursements||[]){if(link.status==='unlinked'||link.transactionId!==transaction.id&&link.reimbursesTransactionId!==transaction.id)continue;const otherId=link.transactionId===transaction.id?link.reimbursesTransactionId:link.transactionId,other=state.transactions.find(row=>row.id===otherId);if(other&&transactionOwner(state,other,accountOwnerOverride)!==owner)conflicts.push(`Transaction “${transaction.merchant||transaction.id}” has a reimbursement linked to another profile.`);}
  for(const match of state.commitmentMatches||[]){if(match.status==='unlinked'||match.transactionId!==transaction.id||reassignedCommitmentIds.has(match.commitmentId))continue;const commitment=state.commitments.find(row=>row.id===match.commitmentId&&row.status!=='cancelled');if(commitment?.profileId&&commitment.profileId!==owner)conflicts.push(`Transaction “${transaction.merchant||transaction.id}” is matched to a commitment owned by another profile.`);}
  return conflicts;
}
function batchOwnershipConflicts(state,transactionIds,accountIds,profileId){
  if(profileId===undefined||profileId===null||profileId==='combined')return [];
  if(!['peter','maddie','joint'].includes(profileId))return ['Choose Combined Budget, Peter, Maddie, or Joint before undoing this batch.'];
  const conflicts=[];
  for(const id of transactionIds||[]){const row=state.transactions.find(value=>value.id===id);if(row&&transactionOwner(state,row)!==profileId)conflicts.push('This batch includes transactions owned by another profile.');}
  for(const id of accountIds||[]){const row=state.accounts.find(value=>value.id===id);if(row&&row.profileId!==profileId)conflicts.push('This batch includes accounts owned by another profile.');}
  return [...new Set(conflicts)];
}
function accountOwnershipPlan(state,accountId,targetProfile){
  const dependencies=[],blockers=[],accountOwnerOverride={[accountId]:targetProfile},add=(type,row)=>{if(!targetProfile){blockers.push(`Linked ${type} “${row.name||row.lender||row.id}” cannot follow an account with unresolved ownership.`);return;}if(!dependencies.some(value=>value.type===type&&value.id===row.id))dependencies.push({type,id:row.id,name:row.name||row.lender||row.id,from:row.profileId??null,to:targetProfile});};
  for(const allocation of state.goalAllocations||[]){if(allocation.active===false||allocation.accountId!==accountId)continue;const goal=(state.goals||[]).find(row=>row.id===allocation.goalId&&!row.archivedAt);if(!goal||goal.profileId===targetProfile)continue;const otherAccounts=(state.goalAllocations||[]).filter(row=>row.active!==false&&row.goalId===goal.id&&row.accountId!==accountId).map(row=>state.accounts.find(account=>account.id===row.accountId)).filter(Boolean);if(otherAccounts.some(account=>account.profileId!==targetProfile))blockers.push(`Savings goal “${goal.name}” also uses cash from an account that will remain under another profile.`);else{add('goal',goal);for(const scenario of state.scenarios||[])if(scenario.linkedGoalId===goal.id&&scenario.profileId!==targetProfile)add('scenario',scenario);}}
  for(const commitment of state.commitments||[]){if(commitment.status==='cancelled'||commitment.accountId!==accountId||commitment.profileId===targetProfile)continue;const matches=(state.commitmentMatches||[]).filter(row=>row.commitmentId===commitment.id&&row.status!=='unlinked'),incompatible=matches.some(match=>{const transaction=state.transactions.find(row=>row.id===match.transactionId);return transaction&&transactionOwner(state,transaction,accountOwnerOverride)!==targetProfile;});if(incompatible)blockers.push(`Commitment “${commitment.name}” has a matched transaction that would remain under another profile.`);else add('commitment',commitment);}
  for(const mortgage of state.mortgages||[]){if(mortgage.linkedAccountId!==accountId)continue;const property=(state.properties||[]).find(row=>row.id===mortgage.propertyId);if(!property||property.profileId===targetProfile)continue;const related=(state.mortgages||[]).filter(row=>row.propertyId===property.id&&row.linkedAccountId&&row.linkedAccountId!==accountId),foreign=related.some(row=>state.accounts.find(account=>account.id===row.linkedAccountId)?.profileId!==targetProfile);if(foreign)blockers.push(`Property “${property.name}” has another linked liability account under a different profile.`);else add('property',property);}
  const reassignedCommitmentIds=new Set(dependencies.filter(row=>row.type==='commitment').map(row=>row.id));
  for(const transaction of state.transactions||[])if(transaction.accountId===accountId&&(transaction.profileId===undefined||transaction.profileId===null))blockers.push(...transactionOwnershipConflicts(state,transaction,targetProfile,accountOwnerOverride,reassignedCommitmentIds));
  return{dependencies,blockers:[...new Set(blockers)]};
}
function goalAllocationSnapshot(state,goalId){return(state.goalAllocations||[]).filter(row=>row.goalId===goalId&&row.active!==false).map(({id,profileId,accountId,amount})=>({id,profileId:profileId??null,accountId,amount})).sort((a,b)=>a.id.localeCompare(b.id));}
function applyAccountOwnershipDependencies(state,plan,actor,at,revision,batchId){
  const changes=[];for(const dependency of plan.dependencies){const rows=dependency.type==='goal'?state.goals:dependency.type==='commitment'?state.commitments:dependency.type==='scenario'?state.scenarios:[...(state.properties||[]),...(state.mortgages||[]).filter(row=>row.propertyId===dependency.id)],matches=rows.filter(row=>row.id===dependency.id||dependency.type==='property'&&row.propertyId===dependency.id);for(const row of matches){if(row.profileId===dependency.to)continue;const before=row.profileId??null,entityType=dependency.type==='property'?(row.id===dependency.id?'property':'mortgage'):dependency.type;row.profileId=dependency.to;let allocationProfiles;if(entityType==='goal'){allocationProfiles=[];for(const allocation of state.goalAllocations||[])if(allocation.goalId===row.id&&allocation.active!==false){allocationProfiles.push({id:allocation.id,before:allocation.profileId??null});allocation.profileId=dependency.to;}}row.profileEditVersion=(Number.isSafeInteger(row.profileEditVersion)?row.profileEditVersion:0)+1;row.profileAttributionHistory=[...(row.profileAttributionHistory||[]),{before,after:row.profileId,actor,at,revision,batchId}].slice(-20);changes.push({type:entityType,id:row.id,before,after:row.profileId,afterEditVersion:row.profileEditVersion,...(entityType==='goal'?{allocationProfiles,afterAllocations:goalAllocationSnapshot(state,row.id)}:{}),...(entityType==='mortgage'?{propertyId:row.propertyId??null}:{}),...(entityType==='scenario'?{linkedGoalId:row.linkedGoalId??null}:{}),...(entityType==='property'?{mortgageIds:(state.mortgages||[]).filter(item=>item.propertyId===row.id).map(item=>item.id).sort()}:{})});}}
  return changes;
}
function ownershipDependencyRow(state,change){return(change.type==='goal'?state.goals:change.type==='commitment'?state.commitments:change.type==='scenario'?state.scenarios:change.type==='property'?state.properties:state.mortgages)?.find(row=>row.id===change.id);}
function ownershipBatchDependenciesConflict(state,batch){const changes=batch.dependencies||[];return changes.some(change=>{const row=ownershipDependencyRow(state,change);if(!row||row.profileId!==change.after||row.profileEditVersion!==change.afterEditVersion||change.type==='mortgage'&&(row.propertyId??null)!==change.propertyId||change.type==='scenario'&&(row.linkedGoalId??null)!==change.linkedGoalId||change.type==='goal'&&JSON.stringify(goalAllocationSnapshot(state,change.id))!==JSON.stringify(change.afterAllocations||[]))return true;if(change.type==='property'){const expected=change.mortgageIds||[],actual=(state.mortgages||[]).filter(item=>item.propertyId===change.id).map(item=>item.id).sort();if(expected.length!==actual.length||expected.some((id,index)=>id!==actual[index]))return true;}return false;});}
function ownershipPlanDependenciesCovered(plan,batch){const changes=batch.dependencies||[];return plan.dependencies.every(dependency=>changes.some(change=>change.type===dependency.type&&change.id===dependency.id));}
function reverseOwnershipDependencies(state,batch,actor,at,revision){for(const change of batch.dependencies||[]){const row=ownershipDependencyRow(state,change);row.profileId=change.before;row.profileEditVersion=(Number.isSafeInteger(row.profileEditVersion)?row.profileEditVersion:0)+1;row.profileAttributionHistory=[...(row.profileAttributionHistory||[]),{before:change.after,after:change.before,actor,at,revision,undoOf:batch.id}].slice(-20);if(change.type==='goal')for(const prior of change.allocationProfiles||[]){const allocation=(state.goalAllocations||[]).find(item=>item.id===prior.id);if(allocation)allocation.profileId=prior.before;}}}
async function mutate(env, update) {
  return repositoryFor(env).mutate(async state => {
    await update(state);
    state.revision = (Number.isSafeInteger(state.revision) ? state.revision : 0) + 1;
  });
}
async function mutateBudget(env, update, profileId='peter') {
  const repository=repositoryFor(env);
  if(typeof repository.mutateBudgetState==='function')return repository.mutateBudgetState(async state=>{await update(state);state.revision=(Number.isSafeInteger(state.revision)?state.revision:0)+1;},profileId);
  return mutate(env,update);
}
async function mutateOwner(env, update) {
  const repository=repositoryFor(env);
  if(typeof repository.mutateOwnerState==='function')return repository.mutateOwnerState(async state=>{await update(state);state.revision=(Number.isSafeInteger(state.revision)?state.revision:0)+1;});
  return mutate(env,update);
}
async function mutateTransactions(env, ids, update) {
  const repository=repositoryFor(env);
  if(typeof repository.mutateTransactionSubset==='function')return repository.mutateTransactionSubset(ids,async state=>{await update(state);});
  return mutate(env,update);
}
class OperationReplay extends Error { constructor(){super('Stored operation result replay.');this.operationReplay=true;} }
const BUDGET_HISTORY_SCOPES=new Set(['budget','budget-reset','income-plan','income-plan-reset','budget-outlook','category-create','budget-history-revert','budget-stop-future']);
function budgetHistorySnapshot(state){
  const keyed=(rows,keyOf,valueOf)=>Object.fromEntries((rows||[]).map(row=>[keyOf(row),valueOf(row)]));
  return{budgets:keyed(state.budgetTemplates,row=>`${row.categoryId}:${row.effectiveFrom}`,row=>({amount:row.amount,schedule:state.budgetTemplateSchedules?.[`${row.categoryId}:${row.effectiveFrom}`]||null})),monthBudgets:Object.fromEntries(Object.entries(state.monthlyBudgets||{}).map(([key,amount])=>[key,{amount,schedule:state.monthlyBudgetSchedules?.[key]||null}])),incomeTemplates:keyed(state.incomePlanTemplates,row=>row.effectiveFrom,row=>row.amount),incomeMonths:{...(state.monthlyIncomePlans||{})},outlooks:{...(state.monthlyBudgetOutlooks||{})}};
}
function budgetHistoryEntries(before,after,{scope,operationId,revision,createdAt,profileId='peter'}){
  if(!BUDGET_HISTORY_SCOPES.has(scope))return[];
  const entries=[];
  const compare=(recordType,left,right,parseKey)=>{for(const key of new Set([...Object.keys(left),...Object.keys(right)])){const previous=left[key]??null,next=right[key]??null;if(JSON.stringify(previous)===JSON.stringify(next))continue;const parts=parseKey(key);entries.push({id:crypto.randomUUID(),recordType,categoryId:parts.categoryId||null,month:parts.month||null,scope:parts.scope||null,profileId,action:scope,before:previous,after:next,revision,operationId:operationId||null,createdAt});}};
  compare('budget',before.budgets,after.budgets,key=>{const index=key.lastIndexOf(':');return{categoryId:key.slice(0,index),month:key.slice(index+1),scope:'recurring'};});
  compare('budget',before.monthBudgets,after.monthBudgets,key=>({categoryId:key.slice(8),month:key.slice(0,7),scope:'month'}));
  compare('income',before.incomeTemplates,after.incomeTemplates,key=>({month:key,scope:'recurring'}));
  compare('income',before.incomeMonths,after.incomeMonths,key=>({month:key,scope:'month'}));
  compare('outlook',before.outlooks,after.outlooks,key=>({month:key,scope:'month'}));
  return entries;
}
async function operationFingerprint(scope,input){
  const operationId=input?.clientOperationId;
  if(operationId===undefined)return null;
  if(typeof operationId!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(operationId))throw apiError('Invalid save operation identifier.');
  const payload={...input};delete payload.clientOperationId;
  return{operationId,payloadDigest:await operationPayloadDigest(scope,payload)};
}
async function findOperationReplay(env,state,scope,input){
  const operation=await operationFingerprint(scope,input);if(!operation)return{found:false};
  const repository=repositoryFor(env),existing=await repository.readOperationResult?.(operation.operationId)||(state.operationResults||[]).find(record=>record.id===operation.operationId);
  if(!existing)return{found:false};
  const digest=existing.payloadDigest??(typeof existing.fingerprint==='string'?await crypto.subtle.digest('SHA-256',new TextEncoder().encode(existing.fingerprint)).then(bytes=>[...new Uint8Array(bytes)].map(byte=>byte.toString(16).padStart(2,'0')).join('')):null);
  if(existing.scope!==undefined&&existing.scope!==scope||digest!==operation.payloadDigest)throw apiError('This save identifier was already used for different values. Start a new save.',409);
  return{found:true,response:existing.response};
}
async function mutateWithReplay(env,scope,input,update,buildResult,transactionIds=null,strategy='default'){
  const targetProfile=strategy==='budget'?(input.profileId||'peter'):null;if(targetProfile&&!['peter','maddie','joint'].includes(targetProfile))throw apiError('Choose Peter, Maddie, or Joint as the budget owner.');
  const operation=await operationFingerprint(scope,input),repository=repositoryFor(env);let result;
  const trackedUpdate=async state=>{const before=BUDGET_HISTORY_SCOPES.has(scope)?budgetHistorySnapshot(state):null;await update(state);if(before){const revision=(Number.isSafeInteger(state.revision)?state.revision:0)+1,createdAt=new Date().toISOString();state._pendingBudgetHistory=budgetHistoryEntries(before,budgetHistorySnapshot(state),{scope,operationId:operation?.operationId,revision,createdAt,profileId:state._budgetProfileId||targetProfile||'peter'});}};
  if(!operation){const state=strategy==='owner'?await mutateOwner(env,trackedUpdate):strategy==='budget'?await mutateBudget(env,trackedUpdate,targetProfile):strategy==='holdings'?await mutate(env,trackedUpdate):transactionIds?await mutateTransactions(env,transactionIds,trackedUpdate):await mutate(env,trackedUpdate);return{state,result:buildResult(state,state.revision),replayed:false};}
  const{operationId,payloadDigest}=operation;
  const apply=async state=>{
    const before=BUDGET_HISTORY_SCOPES.has(scope)?budgetHistorySnapshot(state):null;await update(state);
    const revision=(Number.isSafeInteger(state.revision)?state.revision:0)+1;
    state.revision=revision;
    if(before)state._pendingBudgetHistory=budgetHistoryEntries(before,budgetHistorySnapshot(state),{scope,operationId,revision,createdAt:new Date().toISOString(),profileId:state._budgetProfileId||targetProfile||'peter'});
    result=buildResult(state,revision);
  };
  const outcome=await repository.mutateWithOperation({id:operationId,scope,payloadDigest},async state=>{await apply(state);return{id:operationId,scope,payloadDigest,response:result,revision:state.revision,createdAt:new Date().toISOString()};},{strategy:transactionIds?'transactions':strategy==='budget'?`budget:${targetProfile}`:strategy,transactionIds:transactionIds||[]});
  return{state:outcome.state,result:outcome.result,replayed:outcome.replayed};
}
function checkRevision(state,input) { const revision=Number.isSafeInteger(state.revision)?state.revision:0;if(!Number.isSafeInteger(input?.revision)||input.revision<0)throw apiError('Refresh this dashboard before saving changes.',409);if(input.revision!==revision)throw apiError('This data changed in another tab. Reload it and try again.',409); }
async function body(request) {
  const text = await request.text();
  if (text.length > 2_000_000) throw apiError('This upload is too large.', 413);
  try { return JSON.parse(text); } catch { throw apiError('Invalid request.'); }
}
async function plaid(env, path, params) {
  if (!ready(env)) throw apiError('Bank connections need setup. See the Banks page.', 503);
  const retryable=['/transactions/sync','/accounts/get','/investments/holdings/get'].includes(path),maxAttempts=retryable?3:1;
  for(let attempt=0;attempt<maxAttempts;attempt++){
    try{
      const result=await fetch(`https://${env.PLAID_ENV}.plaid.com${path}`,{method:'POST',headers:{'Content-Type':'application/json','Plaid-Version':'2020-09-14'},body:JSON.stringify({client_id:env.PLAID_CLIENT_ID,secret:env.PLAID_SECRET,...params}),signal:AbortSignal.timeout(25000)});
      let data;try{data=await result.json();}catch{data={};}
      if(result.ok)return data;
      if(retryable&&(result.status===429||result.status>=500)&&attempt+1<maxAttempts){await new Promise(resolve=>setTimeout(resolve,300*(2**attempt)));continue;}
      const messages={ITEM_LOGIN_REQUIRED:'Reconnect this account to resume updates.',PRODUCT_NOT_ENABLED:'Enable the requested product in your Plaid dashboard before connecting this account.',INSTITUTION_NOT_SUPPORTED:'This provider does not support the selected connection type.',NO_INVESTMENT_ACCOUNTS:'No supported investment accounts were found at this provider.',PRODUCT_NOT_READY:'Account data is still being prepared. Try syncing again shortly.',ADDITIONAL_CONSENT_REQUIRED:'Reconnect this account to authorize the required data access.',RATE_LIMIT_EXCEEDED:'The provider is rate-limiting updates. Try syncing again later.'};
      const error=apiError(messages[data.error_code]||'The account connection could not be updated. Please try again later.',502);error.plaidCode=data.error_code;throw error;
    }catch(error){if(error.status)throw error;if(!retryable||attempt+1>=maxAttempts)throw error;await new Promise(resolve=>setTimeout(resolve,300*(2**attempt)));}
  }
  throw apiError('The provider did not respond after retrying.',502);
}
async function tokenKey(env) {
  let bytes;
  try { bytes = Uint8Array.from(atob(env.TOKEN_ENCRYPTION_KEY), c => c.charCodeAt(0)); } catch { throw apiError('Bank encryption needs setup.', 503); }
  if (bytes.length !== 32) throw apiError('Bank encryption needs setup.', 503);
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
const base64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)));
export function parseCSV(text, allowedCategories = CATEGORIES, options = {}) {
  const rows=[];let row=[],value='',quoted=false,afterQuote=false,line=1,rowLine=1;
  text=String(text).replace(/^\uFEFF/,'');
  for(let i=0;i<text.length;i++){
    const c=text[i];
    if(quoted){
      if(c==="\""&&text[i+1]==='"'){value+='"';i++;}
      else if(c==='"'){quoted=false;afterQuote=true;}
      else{value+=c;if(c==='\n')line++;}
    }else if(c==='"'){
      if(value!==''||afterQuote)throw apiError('Unexpected quote at CSV row '+rowLine+'.');quoted=true;
    }else if(c===','){
      row.push(value);value='';afterQuote=false;
    }else if(c==='\n'||c==='\r'){
      row.push(value);if(row.some(v=>v.trim()))rows.push({values:row,line:rowLine});row=[];value='';afterQuote=false;if(c==='\r'&&text[i+1]==='\n')i++;line++;rowLine=line;
    }else if(afterQuote){if(!/\s/.test(c))throw apiError('Unexpected text after a quoted CSV field at row '+rowLine+'.');}
    else value+=c;
  }
  if(quoted)throw apiError('A quoted CSV field is not closed.');
  row.push(value);if(row.some(v=>v.trim()))rows.push({values:row,line:rowLine});
  if(rows.length<2)throw apiError('Add a header row and at least one transaction.');
  const header=rows.shift().values.map(v=>v.trim());
  if(new Set(header.map(v=>v.normalize('NFKC').toLocaleLowerCase('en-US'))).size!==header.length)throw apiError('CSV column names must be unique.');
  if(rows.length>5000)throw apiError('Import up to 5,000 transactions at a time.');
  const names=Object.fromEntries(header.map(h=>[h.normalize('NFKC').trim().toLocaleLowerCase('en-US'),h]));
  const mapping={date:names.date,merchant:names.merchant||names.description,amount:names.amount,category:names.category,currency:names.currency,status:names.status,account:names.account||names['account name'],...(options.columnMapping||{})};
  for(const field of ['date','merchant','amount'])if(!mapping[field]||!header.includes(mapping[field]))throw apiError('Select a CSV column for '+field+'.');
  for(const field of ['category','currency','status','account'])if(mapping[field]&&!header.includes(mapping[field]))throw apiError('Select a valid CSV column for '+field+'.');
  const selectedColumns=Object.values(mapping).filter(Boolean);if(new Set(selectedColumns).size!==selectedColumns.length)throw apiError('Each selected CSV field needs a separate column.');
  const dateFormat=options.dateFormat||'YYYY-MM-DD',amountMode=options.amountMode||'positive-spending',categoryMapping=options.categoryMapping||{};
  if(!['YYYY-MM-DD','MM/DD/YYYY','DD/MM/YYYY'].includes(dateFormat))throw apiError('Choose a supported date format.');
  if(!['positive-spending','negative-spending'].includes(amountMode))throw apiError('Choose a supported amount sign convention.');
  return rows.map(({values,line:rowNumber})=>{
    if(values.length!==header.length)throw apiError('CSV row '+rowNumber+' has '+values.length+' fields; expected '+header.length+'.');
    const get=key=>mapping[key]?(values[header.indexOf(mapping[key])]||'').trim():'';
    let date=get('date');
    if(dateFormat==='MM/DD/YYYY'&&/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(date)){const [m,d,y]=date.split('/');date=`${y}-${m.padStart(2,'0')}-${d.padStart(2,'0')}`;}
    if(dateFormat==='DD/MM/YYYY'&&/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(date)){const [d,m,y]=date.split('/');date=`${y}-${m.padStart(2,'0')}-${d.padStart(2,'0')}`;}
    const merchant=get('merchant'),amount=get('amount'),sourceCategory=get('category')||'Other',accountName=get('account');
    if(!validDateOnly(date))throw apiError('Invalid date at CSV row '+rowNumber+'.');
    if(!merchant||merchant.length>300)throw apiError('Invalid merchant at CSV row '+rowNumber+'.');
    if(mapping.account&&(!accountName||accountName.length>100))throw apiError('Enter an account name in the Account column at CSV row '+rowNumber+'.');
    if(!/^-?\d{1,9}(\.\d{1,2})?$/.test(amount))throw apiError('Use a plain amount with up to two decimal places at CSV row '+rowNumber+'.');
    const choices=Array.isArray(options.categories)&&options.categories.length?options.categories:null;
    const resolveCategory=value=>{
      if(typeof value!=='string'||!value)return null;
      if(choices){const byId=choices.find(choice=>choice.id===value);if(byId)return byId;const named=choices.filter(choice=>choice.name===value);if(named.length===1)return named[0];if(named.length>1)return null;return allowedCategories.includes(value)?{name:value}:null;}
      return allowedCategories.includes(value)?{name:value}:null;
    };
    let resolved=resolveCategory(sourceCategory),category=resolved?.name||sourceCategory,categoryId=resolved?.id||null,unknownCategory=null,storedSourceCategory=null;
    if(!resolved){
      const mapped=categoryMapping[sourceCategory]?resolveCategory(categoryMapping[sourceCategory]):null;
      if(mapped){storedSourceCategory=sourceCategory;category=mapped.name;categoryId=mapped.id||null;}
      else if(options.allowUnknownCategories){unknownCategory=sourceCategory;category='Other';categoryId=null;}
      else throw apiError('Unknown category at CSV row '+rowNumber+': '+sourceCategory+'. Map it to an existing bucket or create that bucket first.');
    }
    const currency=get('currency');if(currency&&currency!=='USD')throw apiError('CSV import currently supports USD only.');
    const status=get('status').toLowerCase();if(status&&!['pending','posted'].includes(status))throw apiError('Use Posted or Pending status at CSV row '+rowNumber+'.');
    const centsAmount=Math.round(Number(amount)*100)*(amountMode==='negative-spending'?-1:1);
    return{date,merchant,amount:centsAmount,category,...(categoryId?{categoryId}:{}),pending:status==='pending',currency:'USD',...(accountName?{accountName}:{}),...(unknownCategory?{unknownCategory}:{}),...(storedSourceCategory?{sourceCategory:storedSourceCategory}:{}),sourceRow:rowNumber};
  });
}
async function hash(text) { return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map(b => b.toString(16).padStart(2,'0')).join(''); }
function transactionFingerprint(row){return [row.date,String(row.merchant||'').normalize('NFKC').trim().replace(/\s+/g,' ').toLocaleLowerCase('en-US'),row.amount,row.currency||'USD'].join('|');}
async function prepareCsvImport(input,state){
  const accountColumn=typeof input.columnMapping?.account==='string'&&input.columnMapping.account.length>0,providedName=typeof input.account==='string'?input.account.trim():'';
  if(typeof input.csv!=='string'||input.csv.length>1_000_000||providedName.length>100||!accountColumn&&!providedName)throw apiError('Choose a CSV under 1 MB and enter a default account name, or map an Account column.');
  const name=providedName,accountId=name?'csv:'+await hash((input.profileId||'unassigned')+'\n'+name.normalize('NFKC').toLocaleLowerCase('en-US')):null,fileId=await hash((input.profileId||'unassigned')+'\n'+(accountColumn?'csv-account-column':'csv:'+accountId)+'\n'+input.csv);
  const options={columnMapping:input.columnMapping||{},dateFormat:input.dateFormat||'YYYY-MM-DD',amountMode:input.amountMode||'positive-spending',categoryMapping:input.categoryMapping||{},allowUnknownCategories:true};
  const importChoices=categoryCatalog(state).filter(category=>isTransactionCategory(category,state.budgetItemSettings)&&(!input.profileId||category.system||(category.profileId||'peter')===input.profileId)).map(category=>({id:category.id,name:category.name,profileId:category.profileId??null,system:!!category.system}));
  const parsedRows=parseCSV(input.csv,[...new Set(importChoices.map(category=>category.name))],{...options,categories:importChoices}),accountCache=new Map(),accounts=[];
  const rows=[];
  for(const row of parsedRows){
    const accountName=row.accountName||name,key=accountName.normalize('NFKC').trim().replace(/\s+/g,' ').toLocaleLowerCase('en-US');
    if(!key)throw apiError('Choose a default account or map a non-empty Account column.');
    if(!accountCache.has(key)){
      const matches=(state.accounts||[]).filter(account=>String(account.name||'').normalize('NFKC').trim().replace(/\s+/g,' ').toLocaleLowerCase('en-US')===key&&(!input.profileId||account.profileId===input.profileId));
      if(matches.length>1)throw apiError('More than one saved account with this name belongs to the selected profile. Rename or review those accounts before importing this file.');
      const id=matches[0]?.id||'csv:'+await hash((input.profileId||'unassigned')+'\n'+key),resolved={id,name:matches[0]?.name||accountName};accountCache.set(key,resolved);if(!matches.length)accounts.push({id:resolved.id,name:resolved.name});
    }
    rows.push({...row,accountName,accountId:accountCache.get(key).id});
  }
  const unknownCategories=[...new Set(rows.map(row=>row.unknownCategory).filter(Boolean))];
  const existingBatch=(state.importBatches||[]).find(batch=>batch.id===fileId);
  const fingerprints=new Map();for(const transaction of state.transactions){const key=transactionFingerprint(transaction);if(!fingerprints.has(key))fingerprints.set(key,[]);fingerprints.get(key).push(transaction);}
  const overlaps=existingBatch?[]:rows.flatMap((row,index)=>{const candidates=fingerprints.get(transactionFingerprint(row))||[];return candidates.length?[{row:index+1,date:row.date,merchant:row.merchant,amount:row.amount,existingIds:candidates.slice(0,3).map(t=>t.id)}]:[];});
  const firstRecord=input.csv.replace(/^\uFEFF/,'').split(/\r?\n/,1)[0],headers=[...firstRecord.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g)].map(match=>(match[1]??match[2]??'').replaceAll('""','"').trim()).filter((_,index)=>index===0||true);
  return{name:name||`${accountCache.size} accounts`,accountId,fileId,accounts:[...accountCache.values()],newAccounts:accounts,rows,unknownCategories,existingBatch,overlaps,revision:Number.isSafeInteger(state.revision)?state.revision:0,headers};
}

async function encryptToken(env, token) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return { iv: base64(iv), data: base64(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await tokenKey(env), new TextEncoder().encode(token))) };
}
async function decryptToken(env, value) {
  const decode = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decode(value.iv) }, await tokenKey(env), decode(value.data)));
}
const syncRunners=new WeakMap();
function assertSyncOwner(state,jobId){if(state.syncJob?.id!==jobId||state.syncJob.status!=='running')throw apiError('Sync job was superseded. Please try again.',409);if(Date.now()-Date.parse(state.syncJob.startedAt)>15*60_000)throw apiError('Sync exceeded its 15-minute run limit.',504);}
async function syncOwned(env,jobId){const {state}=await readState(env);if(state.syncJob?.id!==jobId||state.syncJob.status!=='running')throw apiError('Sync job is no longer active.',409);if(Date.now()-Date.parse(state.syncJob.startedAt)>15*60_000)throw apiError('Sync exceeded its 15-minute run limit.',504);return state;}
async function runSyncJob(env,jobId){
  const failures=[];
  try{
    const initial=await syncOwned(env,jobId),items=initial.items.filter(item=>item.lifecycle!=='unlinked');
    for(const item of items){
      await syncOwned(env,jobId);
      try{
        if(!item.environment||item.environment!==env.PLAID_ENV)throw apiError('Connection environment must be verified before syncing. Reconnect only after the saved environment is confirmed.');
        const access_token=await decryptToken(env,item.token);
        if(item.product==='investments'){
          const data=await plaid(env,'/investments/holdings/get',{access_token});
          const holdings=investmentHoldings(data,item.id);
          await mutate(env,s=>{
            assertSyncOwner(s,jobId);
            const liveItem=s.items.find(i=>i.id===item.id);if(!liveItem||liveItem.lifecycle==='unlinked')return;
            const previous=s.holdings||[];
            const refreshed=holdings.map(holding=>{
              const old=previous.find(row=>row.itemId===holding.itemId&&row.accountId===holding.accountId&&row.securityId===holding.securityId);
              return old?{...holding,...(old.profileId?{profileId:old.profileId}:{}),...(old.profileAttributionHistory?{profileAttributionHistory:old.profileAttributionHistory}:{}),...(old.profileEditVersion?{profileEditVersion:old.profileEditVersion}:{})}:holding;
            });
            s.holdings=previous.filter(h=>h.itemId!==item.id).concat(refreshed);
            const providerToLocal=replaceProviderAccounts(s,item.id,data.accounts);remapProviderAccountReferences(s,item.id,providerToLocal);
            liveItem.lastAttempt=liveItem.lastAttempt||new Date().toISOString();liveItem.lastSync=new Date().toISOString();liveItem.lastSuccess=liveItem.lastSync;liveItem.error=null;
            s.syncJob.completed+=1;s.syncJob.lastHeartbeatAt=new Date().toISOString();
          });
          continue;
        }
        let result;
        for(let attempt=0;attempt<3;attempt++){
          let cursor=item.cursor||undefined;const pages=[];
          try{
            for(let page=0;;page++){
              if(page>=100)throw apiError('This bank has more history than one sync can process.',502);
              await syncOwned(env,jobId);
              const data=await plaid(env,'/transactions/sync',{access_token,...(cursor?{cursor}:{}),count:500});
              pages.push({added:data.added,modified:data.modified,removed:data.removed});cursor=data.next_cursor;if(!data.has_more)break;
            }
            result={pages,cursor};break;
          }catch(e){if(e.plaidCode!=='TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION'||attempt===2)throw e;}
        }
        const accountData=await plaid(env,'/accounts/get',{access_token});
        const affectedIds=[...new Set(result.pages.flatMap(page=>[
          ...(page.added||[]).flatMap(transaction=>[transaction.transaction_id,transaction.pending_transaction_id].filter(Boolean)),
          ...(page.modified||[]).flatMap(transaction=>[transaction.transaction_id,transaction.pending_transaction_id].filter(Boolean)),
          ...(page.removed||[]).map(transaction=>transaction.transaction_id).filter(Boolean)
        ]))];
        await mutateTransactions(env,affectedIds,s=>{
          assertSyncOwner(s,jobId);
          const liveItem=s.items.find(i=>i.id===item.id);if(!liveItem||liveItem.lifecycle==='unlinked')return;
          applySyncPages(s,item.id,result.pages);liveItem.cursor=result.cursor;liveItem.lastSync=new Date().toISOString();liveItem.lastSuccess=liveItem.lastSync;liveItem.error=null;
          reconcileTransactionAutomation(s,{seed:seedRules});
          const oldAccountIds=s.accounts.filter(account=>account.itemId===item.id).map(account=>account.id);
          const providerToLocal=replaceProviderAccounts(s,item.id,accountData.accounts);remapProviderAccountReferences(s,item.id,providerToLocal);
          const remainingAccountIds=new Set(s.accounts.filter(account=>account.itemId===item.id).map(account=>account.id));s._deleteAccountIds=oldAccountIds.filter(id=>!remainingAccountIds.has(id));
          s.syncJob.completed+=1;s.syncJob.lastHeartbeatAt=new Date().toISOString();
        });
      }catch(error){
        if(error.status===409&&error.message==='Sync job is no longer active.')throw error;
        const failure={bank:item.name,message:error.status?error.message:'Bank update failed. Try again later.'};failures.push(failure);
        await mutate(env,s=>{assertSyncOwner(s,jobId);const liveItem=s.items.find(i=>i.id===item.id);if(liveItem){liveItem.lastAttempt=new Date().toISOString();liveItem.error=failure.message;}s.syncJob.completed+=1;s.syncJob.failures.push(failure);s.syncJob.lastHeartbeatAt=new Date().toISOString();});
      }
    }
    await mutate(env,s=>{assertSyncOwner(s,jobId);const now=new Date().toISOString();s.syncJob.status=failures.length===0?'succeeded':failures.length===items.length?'failed':'partial';s.syncJob.finishedAt=now;s.syncJob.lastHeartbeatAt=now;if(!failures.length){s.lastSync=now;appendDailyBalanceSnapshots(s,'sync');}});
  }catch(error){
    await mutate(env,s=>{if(s.syncJob?.id===jobId&&s.syncJob.status==='running'){s.syncJob.status='failed';s.syncJob.finishedAt=new Date().toISOString();s.syncJob.failures.push({bank:'Sync',message:error.status?error.message:'Sync stopped unexpectedly.'});}}).catch(()=>{});
  }finally{if(syncRunners.get(env)?.id===jobId)syncRunners.delete(env);}
}
async function startSync(env,source='manual'){
  if(env.shutdownRequested)throw apiError('The local server is shutting down. Try again after it restarts.',503);
  const {state:current}=await readState(env),active=current.items.filter(item=>item.lifecycle!=='unlinked');
  if(!active.length)return{job:{id:null,status:'skipped',failures:[],completed:0,total:0}};
  const running=current.syncJob?.status==='running';
  if(running&&syncRunners.get(env)?.id===current.syncJob.id)return{job:current.syncJob,joined:true};
  if(running)await mutate(env,s=>{if(s.syncJob?.id===current.syncJob.id&&s.syncJob.status==='running'){s.syncJob.status='interrupted';s.syncJob.finishedAt=new Date().toISOString();s.syncJob.failures=[...(s.syncJob.failures||[]),{bank:'Sync',message:'The previous sync stopped before it completed. Start another sync to continue.'}];}});
  const id=crypto.randomUUID(),startedAt=new Date().toISOString();
  let saved;try{saved=await mutate(env,s=>{if(s.syncJob?.status==='running')throw apiError('A bank sync is already running.',409);const items=s.items.filter(item=>item.lifecycle!=='unlinked');s.syncJob={id,status:'running',source,startedAt,lastHeartbeatAt:startedAt,finishedAt:null,total:items.length,completed:0,failures:[]};for(const item of items)item.lastAttempt=startedAt;});}catch(error){if(error.status===409){const {state:latest}=await readState(env);if(latest.syncJob?.status==='running'&&syncRunners.get(env)?.id===latest.syncJob.id)return{job:latest.syncJob,joined:true};}throw error;}
  const runner=Promise.resolve().then(()=>runSyncJob(env,id));syncRunners.set(env,{id,promise:runner});
  return{job:saved.syncJob,joined:false};
}
async function syncStatus(env){const repository=repositoryFor(env);let state=typeof repository.readSyncJob==='function'?{syncJob:await repository.readSyncJob()}:(await readState(env)).state;if(state.syncJob?.status==='running'&&!syncRunners.has(env)){const id=state.syncJob.id;state=await mutate(env,s=>{if(s.syncJob?.id===id&&s.syncJob.status==='running'){s.syncJob.status='interrupted';s.syncJob.finishedAt=new Date().toISOString();s.syncJob.failures=[...(s.syncJob.failures||[]),{bank:'Sync',message:'The previous sync stopped before it completed.'}];}});}return state.syncJob||null;}
async function drainSync(env,timeoutMs=10_000){env.shutdownRequested=true;const active=syncRunners.get(env);if(!active)return true;let timer;const finished=await Promise.race([active.promise.then(()=>true,()=>true),new Promise(resolve=>{timer=setTimeout(()=>resolve(false),Math.max(0,timeoutMs));})]);clearTimeout(timer);return finished&&!syncRunners.has(env);}

async function publicState(state, env) {
  const currentBudgetMonth = monthInReportingZone();
  const templates = budgetTemplates(state), overrides = state.monthlyBudgets || {};
  const budgets = Object.fromEntries(categoryCatalog(state).filter(c=>c.kind==='expense'&&!c.archivedAt&&state.budgetItemSettings?.[c.id]?.itemType!=='allocation').map(c=>[c.name,resolveBudget(templates,overrides,c.id,currentBudgetMonth).amount]).filter(([,amount])=>amount!==null));
  const goalSummary=summarizeGoals(state.goals||[],state.goalAllocations||[],state.accounts,state.items,new Date());
  const propertySummary=summarizeProperties(state.properties||[],state.mortgages||[],state.accounts,state.items||[]);
  let balanceSheet=summarizeBalanceSheet(state.accounts,state.items,propertySummary,new Date());if(state.investmentOwnershipIncomplete)balanceSheet={...balanceSheet,incomplete:true,coverage:{...balanceSheet.coverage,incompleteInvestmentOwnership:true},netWorthLabel:'Known net worth · incomplete investment ownership'};
  const reviewRows=(state.transactions||[]).filter(transaction=>transaction.review===true||transaction.review===undefined&&(hasLowConfidence(transaction)||(transaction.override||transaction.category)==='Other'));
  const reviewedRows=(state.transactions||[]).filter(transaction=>typeof transaction.reviewedAt==='string'&&transaction.reviewedAt);
  const lastReviewedAt=reviewedRows.reduce((latest,transaction)=>transaction.reviewedAt>latest?transaction.reviewedAt:latest,'');
  const lastReview=lastReviewedAt?{reviewedAt:lastReviewedAt,ids:reviewedRows.filter(transaction=>transaction.reviewedAt===lastReviewedAt).map(transaction=>transaction.id)}:null;
  const {operationResults,budgetChangeHistory,...privateSafeState}=state;return { ...privateSafeState, revision:Number.isSafeInteger(state.revision)?state.revision:0, reviewCount:reviewRows.length, lastReview, budgets, budgetTemplates: templates, monthlyBudgets: overrides, monthlyBudgetSchedules:state.monthlyBudgetSchedules||{}, budgetTemplateSchedules:state.budgetTemplateSchedules||{}, incomePlanTemplates:state.incomePlanTemplates||[], monthlyIncomePlans:state.monthlyIncomePlans||{}, monthlyBudgetOutlooks:state.monthlyBudgetOutlooks||{}, annualIncomeRecords:state.annualIncomeRecords||[], annualGrossIncomeRecords:state.annualGrossIncomeRecords||[], budgetHistoryUnavailableBefore: state.budgetHistoryUnavailableBefore || currentBudgetMonth, categories: categories(state), categoryCatalog: categoryCatalog(state), holdings: state.holdings || [], goalSummary, propertySummary, balanceSheet, owner: undefined, lease: undefined, items: state.items.map(({ token, cursor, ...i }) => i), setup: { localOnly: !!env.LOCAL_ONLY, configured: ready(env), environment: env.PLAID_ENV || 'not configured', syncTimer: typeof env.getSyncTimerStatus==='function'?await env.getSyncTimerStatus():{state:'unavailable',enabled:null,active:null}, backup: typeof env.getBackupStatus==='function'?await env.getBackupStatus():{state:'unavailable',timer:{state:'unavailable',enabled:null,active:null}} } };
}
function budgetActuals(state,month){
  const aliases=new Map(Object.entries(state.budgetCategoryIds||{}).map(([id,name])=>[name,id]));
  const allocationIds=new Set(categoryCatalog(state).filter(category=>category.kind==='allocation').map(category=>category.id));
  const investmentAllocationIds=new Set(categoryCatalog(state).filter(category=>isInvestmentAllocation(category,state.budgetItemSettings)).map(category=>category.id));
  let income=0;const categories={},activity={};
  for(const original of state.transactions||[])for(const row of transactionReportingRows(state,original)){if(!row.date?.startsWith(month)||row.pending||row.currency!=='USD')continue;const overridden=typeof row.override==='string'&&row.override.length>0,name=overridden?row.override:row.category,id=(overridden?row.overrideCategoryId:row.categoryId)||aliases.get(name);activity[id||name]=(activity[id||name]||0)+1;
    if(id&&(state.budgetItemSettings?.[id]?.itemType==='allocation'||allocationIds.has(id))&&!investmentAllocationIds.has(id))continue;
    if(name==='Income'){income=addSafeCents(income,-row.amount,'Monthly income');continue;}if(name==='Transfers')continue;const key=id||name;categories[key]=addSafeCents(categories[key]||0,row.amount,'Monthly category spending');
  }
  return{income,categories,activity};
}
function budgetActualsFromRows(state,rows){
  const aliases=new Map(Object.entries(state.budgetCategoryIds||{}).map(([id,name])=>[name,id]));
  const allocationIds=new Set(categoryCatalog(state).filter(category=>category.kind==='allocation').map(category=>category.id));
  const investmentAllocationIds=new Set(categoryCatalog(state).filter(category=>isInvestmentAllocation(category,state.budgetItemSettings)).map(category=>category.id));
  let income=0;const categories={},activity={};
  for(const row of rows){const name=row.category,id=row.categoryId||aliases.get(name),key=id||name;activity[key]=(activity[key]||0)+row.activity;
    if(id&&(state.budgetItemSettings?.[id]?.itemType==='allocation'||allocationIds.has(id))&&!investmentAllocationIds.has(id))continue;
    if(name==='Income'){income=addSafeCents(income,-row.amount,'Monthly income');continue;}if(name==='Transfers')continue;categories[key]=addSafeCents(categories[key]||0,row.amount,'Monthly category spending');
  }
  return{income,categories,activity};
}
function budgetRollovers(state,month){
  const boundary=state.budgetHistoryUnavailableBefore, start=validMonth(boundary)&&boundary<=month?boundary:month;
  const months=[];for(let cursor=start;;){months.push(cursor);if(cursor===month)break;const[year,number]=cursor.split('-').map(Number);cursor=number===12?`${String(year+1).padStart(4,'0')}-01`:`${String(year).padStart(4,'0')}-${String(number+1).padStart(2,'0')}`;}
  const aliases=new Map(Object.entries(state.budgetCategoryIds||{}).map(([id,name])=>[name,id])),actuals=new Map();
  for(const original of state.transactions||[])for(const row of transactionReportingRows(state,original)){const rowMonth=row.date?.slice(0,7);if(!validMonth(rowMonth)||rowMonth<start||rowMonth>=month||row.pending||row.currency!=='USD')continue;const overridden=typeof row.override==='string'&&row.override.length>0,name=overridden?row.override:row.category;if(name==='Income'||name==='Transfers')continue;const id=(overridden?row.overrideCategoryId:row.categoryId)||aliases.get(name);if(!id)continue;const groupedIds=Object.entries(state.budgetItemSettings||{}).filter(([,settings])=>settings.itemType!=='allocation'&&(settings.actualCategoryIds||[]).includes(id)).map(([bucketId])=>bucketId);for(const bucketId of new Set([id,...groupedIds])){const key=`${rowMonth}:${bucketId}`,amount=(actuals.get(key)||0)+row.amount;if(!Number.isSafeInteger(amount))throw new TypeError('Historical bucket spending exceeds the safe integer-cent range.');actuals.set(key,amount);}}
  const templates=budgetTemplates(state),overrides=state.monthlyBudgets||{},result={};
  for(const category of categoryCatalog(state).filter(row=>row.kind==='expense')){let balance=0;for(const historicalMonth of months){const plan=resolveBudget(templates,overrides,category.id,historicalMonth).amount;if(plan===null){balance=0;continue;}if(historicalMonth===month){result[category.id]=balance;break;}const assigned=plan+balance;if(!Number.isSafeInteger(assigned))throw new TypeError('Bucket rollover exceeds the safe integer-cent range.');balance=assigned-(actuals.get(`${historicalMonth}:${category.id}`)||0);if(!Number.isSafeInteger(balance))throw new TypeError('Bucket rollover exceeds the safe integer-cent range.');}}
  return result;
}
function budgetRolloversFromRows(state,month,rows){
  const boundary=state.budgetHistoryUnavailableBefore,start=validMonth(boundary)&&boundary<=month?boundary:month;
  const months=[];for(let cursor=start;;){months.push(cursor);if(cursor===month)break;const[year,number]=cursor.split('-').map(Number);cursor=number===12?`${String(year+1).padStart(4,'0')}-01`:`${String(year).padStart(4,'0')}-${String(number+1).padStart(2,'0')}`;}
  const aliases=new Map(Object.entries(state.budgetCategoryIds||{}).map(([id,name])=>[name,id])),actuals=new Map();
  for(const row of rows){const rowMonth=row.month,name=row.category;if(!validMonth(rowMonth)||rowMonth<start||rowMonth>=month||name==='Income'||name==='Transfers')continue;const id=row.categoryId||aliases.get(name);if(!id)continue;const groupedIds=Object.entries(state.budgetItemSettings||{}).filter(([,settings])=>settings.itemType!=='allocation'&&(settings.actualCategoryIds||[]).includes(id)).map(([bucketId])=>bucketId);for(const bucketId of new Set([id,...groupedIds])){const key=`${rowMonth}:${bucketId}`,amount=addSafeCents(actuals.get(key)||0,row.amount,'Historical bucket spending');actuals.set(key,amount);}}
  const templates=budgetTemplates(state),overrides=state.monthlyBudgets||{},result={};
  for(const category of categoryCatalog(state).filter(row=>row.kind==='expense')){let balance=0;for(const historicalMonth of months){const plan=resolveBudget(templates,overrides,category.id,historicalMonth).amount;if(plan===null){balance=0;continue;}if(historicalMonth===month){result[category.id]=balance;break;}const assigned=addSafeCents(plan,balance,'Bucket rollover');balance=addSafeCents(assigned,-(actuals.get(`${historicalMonth}:${category.id}`)||0),'Bucket rollover');}}
  return result;
}
function scenarioFunding(state, linkedGoalId, asOf=new Date()) {
  const summary=summarizeGoals(state.goals||[],state.goalAllocations||[],state.accounts,state.items,asOf);
  const goal=linkedGoalId?summary.goals.find(value=>value.id===linkedGoalId&&!value.archived):null;
  if(linkedGoalId&&!goal)throw apiError('Choose an active savings goal.');
  return{goal,snapshot:{eligibleCash:summary.unallocatedTotal,allocatedGoalFunds:goal?.backed||0,asOf:asOf.toISOString()}};
}
function requireCompleteSavedScenario(scenario){
  const validation=validateScenarioInput(scenario.inputs||{});
  if(validation)throw apiError('This saved estimate needs input review before it can create a goal or budget: '+validation);
}
export default {
  drain: drainSync,
  async fetch(request, env) {
    try {
      const url = new URL(request.url), path = url.pathname;
      if (request.method === 'GET' && Object.hasOwn(UI_ASSETS, path)) {
        const contentType = path.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8';
        return new Response(UI_ASSETS[path], { headers: { 'Content-Type': contentType, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
      }
      if (path === '/' && request.method === 'GET') return new Response(page(), { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': ready(env) ? "default-src 'self'; script-src 'self' https://cdn.plaid.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://*.plaid.com; frame-src https://*.plaid.com; connect-src 'self' https://*.plaid.com; base-uri 'none'; form-action 'self'; frame-ancestors 'none'" : "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-src 'none'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'" } });
      if (!path.startsWith('/api/')) return new Response('Not found', { status: 404 });
      if (request.method !== 'GET' && request.method !== 'POST') return response({ error: 'Method not allowed' }, 405);
      if (request.method === 'POST' && request.headers.get('Origin') && request.headers.get('Origin') !== url.origin) return response({ error: 'Request origin is not allowed.' }, 403);
      const user = request.headers.get('oai-authenticated-user-id');
      if (!user) return response({ error: 'Local owner access is required.' }, 401);
      if(['link-token','exchange-token','sync','scheduled-sync','sync-status','disconnect','delete-history'].some(action=>path===`/api/${action}`)&&!ready(env))return response({error:'Bank connections are disabled. Import CSV files for local-only operation.'},503);
      const repository=repositoryFor(env);
      if(path==='/api/statement-reconciliation'&&request.method==='GET'){
        const identity=typeof repository.readIdentity==='function'?await repository.readIdentity():(await repository.read()).state;
        if(!hasHouseholdAccess(identity,user,env))return response({error:'This dashboard belongs to another account.'},403);
        const accountId=url.searchParams.get('accountId'),state=(await repository.read()).state;
        if(!accountId)throw apiError('Choose an account.');
        const account=state.accounts.find(row=>row.id===accountId);if(!account)throw apiError('Account not found.',404);
        const records=(state.statementReconciliations||[]).filter(row=>row.accountId===accountId).sort((a,b)=>b.reviewedAt.localeCompare(a.reviewedAt));
        const latest=records[0]||null;
        if(!latest)return response({accountId,review:null,status:'not-reviewed'});
        const current=statementTransactionFingerprint(state.transactions||[],accountId,latest.opening.date,latest.closing.date);
        return response({accountId,review:latest,status:current!==latest.transactionFingerprint?'needs-review':latest.result.complete?'current':'incomplete'});
      }
      if(path==='/api/statement-reconciliation'&&request.method==='POST'){
        const input=await body(request),state=(await repository.read()).state;if(!Number.isSafeInteger(input.revision))throw apiError('Refresh the dashboard before reconciling an account.',409);
        const account=state.accounts.find(row=>row.id===input.accountId);if(!account)throw apiError('Account not found.',404);
        if(!input.opening||!input.closing||!Number.isSafeInteger(input.opening.balance)||!Number.isSafeInteger(input.closing.balance)||!validDateOnly(input.opening.date)||!validDateOnly(input.closing.date))throw apiError('Enter valid statement dates and balances.');
        const result=calculateStatementReconciliation({account,opening:input.opening,closing:input.closing,transactions:state.transactions||[],historyComplete:input.historyComplete===true});
        if(!result.supported)throw apiError(result.reason||'This account cannot be reconciled with this workflow.');
        const transactionFingerprint=statementTransactionFingerprint(state.transactions||[],input.accountId,input.opening.date,input.closing.date),record={id:crypto.randomUUID(),accountId:input.accountId,opening:result.opening,closing:result.closing,result,transactionFingerprint,transactionRevision:Number.isSafeInteger(state.revision)?state.revision:0,calculationVersion:result.calculationVersion,reviewedAt:new Date().toISOString()};
        const mutation=await mutateWithReplay(env,'statement-reconciliation',input,s=>{checkRevision(s,input);s.statementReconciliations||=[];s.statementReconciliations.push(record);s.owner=user;},(s,revision)=>({ok:true,revision,review:record}),null,'owner');return response(mutation.result);
      }
      if(path==='/api/budget-history'&&request.method==='GET'){
        const identity=typeof repository.readIdentity==='function'?await repository.readIdentity():(await repository.read()).state;
        if(!hasHouseholdAccess(identity,user,env))return response({error:'This dashboard belongs to another account.'},403);
        const query=url.searchParams,month=query.get('month')||'',categoryId=query.get('categoryId')||'',limit=Number(query.get('limit')||100),viewProfile=requestedViewProfile(url);if(month&&!validMonth(month)||!Number.isSafeInteger(limit)||limit<1||limit>500)throw apiError('Choose a valid budget history filter.');
        const entries=typeof repository.readBudgetHistory==='function'?await repository.readBudgetHistory({month:month||undefined,categoryId:categoryId||undefined,profileId:viewProfile==='combined'?undefined:viewProfile,limit}):(await repository.read()).state.budgetChangeHistory||[];
        return response({entries:month||categoryId?entries.filter(row=>(!month||row.month===month)&&(!categoryId||row.categoryId===categoryId)):entries.slice(0,limit)});
      }
      if(path==='/api/operation-status'&&request.method==='GET'){
        const operationId=url.searchParams.get('operationId');if(!operationId||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(operationId))throw apiError('Choose a valid operation identifier.');
        const identity=typeof repository.readIdentity==='function'?await repository.readIdentity():(await repository.read()).state;
        if(!hasHouseholdAccess(identity,user,env))return response({error:'This dashboard belongs to another account.'},403);
        const record=await repository.readOperationResult?.(operationId)||(await repository.read()).state.operationResults?.find(row=>row.id===operationId);
        return response(record?{status:'committed',operationId,revision:record.revision??record.response?.revision??null,result:record.response}:{status:'unknown',operationId});
      }
      if(request.method==='GET'&&path==='/api/review-summary'){
        const identity=typeof repository.readIdentity==='function'?await repository.readIdentity():(await repository.read()).state;if(!hasHouseholdAccess(identity,user,env))return response({error:'This dashboard belongs to another account.'},403);
        const viewProfile=requestedViewProfile(url),from=url.searchParams.get('from')||'',to=url.searchParams.get('to')||'';if(from&&!validDateOnly(from)||to&&!validDateOnly(to)||from&&to&&from>to)throw apiError('Choose a valid review date range.');
        if(typeof repository.reviewSummary==='function')return response(await repository.reviewSummary({viewProfile,from,to}));
        const full=(await repository.read()).state,scoped=stateForProfile(full,viewProfile),counts=new Map();
        for(const transaction of scoped.transactions||[]){if(!needsReviewTransaction(transaction)||(from&&transaction.date<from)||(to&&transaction.date>to))continue;const reason=reviewReasonLabel(transaction);counts.set(reason,(counts.get(reason)||0)+1);}
        const byReason=[...counts].map(([reason,count])=>({reason,count})).sort((a,b)=>b.count-a.count||a.reason.localeCompare(b.reason));return response({total:byReason.reduce((sum,row)=>sum+row.count,0),byReason});
      }
      if(request.method==='GET'&&path==='/api/review-suggestions'){
        const identity=typeof repository.readIdentity==='function'?await repository.readIdentity():(await repository.read()).state;if(!hasHouseholdAccess(identity,user,env))return response({error:'This dashboard belongs to another account.'},403);
        const viewProfile=requestedViewProfile(url),limit=Math.min(500,Math.max(1,Number(url.searchParams.get('limit')||500)));if(!Number.isSafeInteger(limit))throw apiError('Choose a valid suggestion limit.');
        let summary;if(typeof repository.reviewSuggestions==='function')summary=await repository.reviewSuggestions({viewProfile,limit});else{const scoped=stateForProfile((await repository.read()).state,viewProfile);summary=buildReviewSuggestions(scoped.transactions||[],{limit,accounts:scoped.accounts||[]});}
        return response({viewProfile,...summary});
      }
      if(request.method==='GET'&&path==='/api/review-groups'){
        const identity=typeof repository.readIdentity==='function'?await repository.readIdentity():(await repository.read()).state;if(!hasHouseholdAccess(identity,user,env))return response({error:'This dashboard belongs to another account.'},403);
        const viewProfile=requestedViewProfile(url),from=url.searchParams.get('from')||'',to=url.searchParams.get('to')||'',reason=(url.searchParams.get('reason')||'').slice(0,120),month=url.searchParams.get('month')||'',rawLimit=Number(url.searchParams.get('limit')||'12'),limit=rawLimit;if(from&&!validDateOnly(from)||to&&!validDateOnly(to)||from&&to&&from>to)throw apiError('Choose a valid review date range.');if(month&&!validMonth(month))throw apiError('Choose a valid review month.');if(!Number.isSafeInteger(limit)||limit<1||limit>100)throw apiError('Choose a valid review group limit.');
        let summary;if(typeof repository.reviewGroups==='function')summary=await repository.reviewGroups({viewProfile,from,to,reason,month,limit});else{const scoped=stateForProfile((await repository.read()).state,viewProfile);summary=summarizeReviewGroups((scoped.transactions||[]).filter(row=>needsReviewTransaction(row)&&(!from||row.date>=from)&&(!to||row.date<=to)&&(!reason||reviewReasonLabel(row)===reason)).map(row=>({merchant:row.merchant,date:row.date,reason:reviewReasonLabel(row)})),{month,limit});}
        return response({viewProfile,from,to,reason,month,limit,...summary});
      }
      if(request.method==='GET'&&path==='/api/balance-history'){
        const identity=typeof repository.readIdentity==='function'?await repository.readIdentity():(await repository.read()).state;if(!hasHouseholdAccess(identity,user,env))return response({error:'This dashboard belongs to another account.'},403);
        const viewProfile=requestedViewProfile(url);
        let query;try{query=normalizeHistoryQuery({viewProfile,from:url.searchParams.get('from')||'',to:url.searchParams.get('to')||'',limit:url.searchParams.get('limit')??undefined});}catch(error){throw apiError(error.message);}
        const {from,to,limit}=query;let snapshots;
        if(typeof repository.readBalanceHistory==='function')snapshots=await repository.readBalanceHistory({viewProfile,from,to,limit:limit+1});
        else{const full=(await repository.read()).state,scoped=stateForProfile(full,viewProfile);snapshots=(scoped.balanceSheetSnapshots||[]).filter(snapshot=>(!from||snapshot.date>=from)&&(!to||snapshot.date<=to)).sort((a,b)=>String(b.date).localeCompare(String(a.date))||String(b.id||'').localeCompare(String(a.id||''))).slice(0,limit+1).reverse();}
        const truncated=snapshots.length>limit;if(truncated)snapshots=snapshots.slice(snapshots.length-limit);
        return response({viewProfile,from,to,limit,truncated,snapshots});
      }
      if(path==='/api/portfolio-targets'&&request.method==='POST'){
        const input=await body(request),viewProfile=input.viewProfile||'combined',keys=['retirement','personal','emergency','savings'];
        if(!['combined','peter','maddie','joint'].includes(viewProfile))throw apiError('Choose Combined Budget, Peter, Maddie, or Joint for target allocation.');
        if(!Number.isSafeInteger(input.revision))throw apiError('Refresh this dashboard before saving target allocation.',409);
        let targets=null;if(input.targets!==null&&input.targets!==undefined){if(typeof input.targets!=='object'||Array.isArray(input.targets))throw apiError('Enter target percentages for retirement, personal investments, emergency fund, and other savings.');const values=keys.map(key=>input.targets[key]);if(values.some(value=>!Number.isInteger(value)||value<0||value>100)||values.reduce((sum,value)=>sum+value,0)!==100)throw apiError('Target percentages must be whole numbers from 0 to 100 that total 100%.');targets=Object.fromEntries(keys.map((key,index)=>[key,values[index]]));}
        const mutation=await mutateWithReplay(env,'portfolio-targets',input,s=>{checkRevision(s,input);s.portfolioTargets={...(s.portfolioTargets||{})};if(targets===null)delete s.portfolioTargets[viewProfile];else s.portfolioTargets[viewProfile]=targets;},(s,revision)=>({ok:true,revision,viewProfile,targets}));
        return response(mutation.result);
      }
      if(request.method==='GET'&&path==='/api/insights'){
        const insightIdentity=typeof repository.readIdentity==='function'?await repository.readIdentity():(await repository.read()).state;if(!hasHouseholdAccess(insightIdentity,user,env))return response({error:'This dashboard belongs to another account.'},403);
        const viewProfile=requestedViewProfile(url),month=url.searchParams.get('month')||monthInReportingZone();if(!validMonth(month))throw apiError('Choose a valid reporting month.');
        const raw=(await repository.read()).state,scoped=stateForProfile(raw,viewProfile),today=dateInReportingZone();
        const trendEligible=month<today||Number(today.slice(8,10))>=20;
        const summaries=trendEligible?await Promise.all([0,1,2,3].map(offset=>repository.queryMonthSummary(monthKeyBefore(month,offset),viewProfile))):[];
        const nextMonthDate=new Date(month+'-01T12:00:00Z');nextMonthDate.setUTCMonth(nextMonthDate.getUTCMonth()+1);
        const monthEnd=new Date(nextMonthDate.getTime()-86400000).toISOString().slice(0,10),monthStart=month+'-01';
        const monthSummary=await repository.queryMonthSummary(month,viewProfile);
        const scopedTransactions=(scoped.transactions||[]).filter(row=>row.date>=monthStart&&row.date<=monthEnd);
        const untilDate=new Date(today+'T12:00:00Z');untilDate.setUTCDate(untilDate.getUTCDate()+30);
        const forecast=commitmentForecast(scoped.commitments||[],today,untilDate.toISOString().slice(0,10),scoped.commitmentMatches||[],scoped.transactions||[]);
        const propertySummary=summarizeProperties(scoped.properties||[],scoped.mortgages||[],scoped.accounts||[],scoped.items||[]);
        const sheet=summarizeBalanceSheet(scoped.accounts||[],scoped.items||[],propertySummary,new Date());
        const startingCash=sheet.includedAccounts.some(account=>account.kind==='cash')?sheet.totals.cash:null;
        const rawSnapshots=typeof repository.readBalanceHistory==='function'?await repository.readBalanceHistory({viewProfile,limit:5000}):(scoped.balanceSheetSnapshots||[]).filter(snapshot=>(snapshot.viewProfile||'combined')===viewProfile).slice(-5000);
        const goalSummary=summarizeGoals(scoped.goals||[],scoped.goalAllocations||[],scoped.accounts||[],scoped.items||[],new Date());
        const actualNetCashFlow=addSafeCents(monthSummary.current.income,-monthSummary.current.spend,'Actual net cash flow');
        const insights=buildLocalInsights({month,summaries,transactions:scoped.transactions||[],accounts:scoped.accounts||[],startingCash,forecast,fromDate:today,partial:sheet.incomplete,snapshots:rawSnapshots,goalSummary,actualNetCashFlow});
        return response({viewProfile,revision:Number.isSafeInteger(raw.revision)?raw.revision:0,...insights});
      }
      const budgetSummaryResponse=await handleBudgetSummaryRoute({request,path,url,repository,user,env,response,apiError,monthInReportingZone,validMonth,budgetActualsFromRows,budgetActuals,budgetRolloversFromRows,budgetRollovers,categoryCatalog,budgetTemplates,requestedViewProfile,stateForProfile,hasHouseholdAccess,resolveBudget,resolveIncomePlan});
      if(budgetSummaryResponse)return budgetSummaryResponse;
      if(request.method==='GET'&&path==='/api/household-summary'){
        const householdIdentity=typeof repository.readIdentity==='function'?await repository.readIdentity():(await repository.read()).state;if(!hasHouseholdAccess(householdIdentity,user,env))return response({error:'This dashboard belongs to another account.'},403);
        const month=url.searchParams.get('month')||monthInReportingZone();if(!validMonth(month))throw apiError('Choose a valid reporting month.');
        const profiles={},categoryComparison={};
        for(const profileId of ['peter','maddie','joint']){
          const analytics=typeof repository.readBudgetAnalytics==='function'?await repository.readBudgetAnalytics(month,profileId):null;
          let full=analytics?.state||(await repository.read()).state;if((full.transactionSplits||[]).length)full=(await repository.read()).state;
          const state=stateForProfile(full,profileId),actuals=analytics&&!(full.transactionSplits||[]).length?budgetActualsFromRows(state,analytics.currentRows):budgetActuals(state,month),rollovers=analytics&&!(full.transactionSplits||[]).length?budgetRolloversFromRows(state,month,analytics.historicalRows):budgetRollovers(state,month);
          let actualSpending=0;for(const amount of Object.values(actuals.categories))actualSpending=addSafeCents(actualSpending,amount,'Profile actual spending');
          const plans=budgetTemplates(state),categoryIds=new Set([...plans.map(row=>row.categoryId),...Object.keys(state.monthlyBudgets||{}).map(key=>key.slice(8))]);let plannedSpending=0,hasPlan=categoryIds.size>0;
          for(const categoryId of categoryIds){const category=categoryCatalog(state).find(row=>row.id===categoryId);if(category?.kind!=='expense')continue;const resolved=resolveBudget(plans,state.monthlyBudgets||{},categoryId,month,state.monthlyBudgetSchedules||{});if(resolved.amount===null){hasPlan=false;continue;}plannedSpending=addSafeCents(plannedSpending,resolved.amount,'Profile planned spending');}
          for(const category of categoryCatalog(state).filter(row=>row.kind==='expense'&&!row.archivedAt)){
            const actual=actuals.categories[category.id]||0,resolved=resolveBudget(plans,state.monthlyBudgets||{},category.id,month,state.monthlyBudgetSchedules||{});
            const key=category.system?`system:${category.normalizedName||normalizeCategory(category.name)}`:category.id;
            categoryComparison[key]||={id:key,name:category.name,system:!!category.system,profiles:{},owners:{}};categoryComparison[key].owners[profileId]=true;
            categoryComparison[key].profiles[profileId]={actual,planned:resolved.amount,rollover:rollovers[category.id]||0,categoryId:category.id,...(category.system?{}:{profileId:category.profileId||'peter'})};
          }
          const projectedIncome=resolveIncomePlan(state.incomePlanTemplates||[],state.monthlyIncomePlans||{},month).amount;
          profiles[profileId]={actualIncome:actuals.income,projectedIncome,actualSpending,plannedSpending:hasPlan?plannedSpending:null,actualNetCashFlow:addSafeCents(actuals.income,-actualSpending,'Profile actual net cash flow'),plannedSurplus:projectedIncome!==null&&hasPlan?addSafeCents(projectedIncome,-plannedSpending,'Profile planned surplus'):null};
        }

        const sum=(key)=>['peter','maddie','joint'].reduce((total,id)=>addSafeCents(total,profiles[id][key],'Household '+key),0),combinedActual=await repository.queryMonthSummary(month,'combined'),classifiedIncome=sum('actualIncome'),classifiedSpending=sum('actualSpending'),unassignedIncome=combinedActual.current.income-classifiedIncome,unassignedSpending=combinedActual.current.spend-classifiedSpending;for(const category of Object.values(categoryComparison)){let classified=0;for(const id of ['peter','maddie','joint'])classified=addSafeCents(classified,category.profiles[id]?.actual||0,'Classified category actual');const actual=category.system?combinedActual.current.categories[category.name]??classified:classified;category.unassignedActual=category.system?actual-classified:0;const owners=['peter','maddie','joint'].filter(id=>category.owners[id]),planned=owners.every(id=>category.profiles[id]?.planned!==null&&category.profiles[id]?.planned!==undefined)?owners.reduce((total,id)=>addSafeCents(total,category.profiles[id].planned,'Household category plan'),0):null,rollover=owners.reduce((total,id)=>addSafeCents(total,category.profiles[id]?.rollover||0,'Household category rollover'),0);category.household={actual,planned,rollover};category.owners=Object.fromEntries(owners.map(id=>[id,true]));}const known=(key)=>['peter','maddie','joint'].every(id=>profiles[id][key]!==null)?sum(key):null;
        const household={actualIncome:combinedActual.current.income,projectedIncome:known('projectedIncome'),actualSpending:combinedActual.current.spend,plannedSpending:known('plannedSpending'),actualNetCashFlow:combinedActual.current.income-combinedActual.current.spend,plannedSurplus:known('plannedSurplus')};
        const raw=(await repository.read()).state,unassignedAccounts=(raw.accounts||[]).filter(row=>!row.profileId).length,unassignedTransactions=(raw.transactions||[]).filter(row=>!row.profileId&&!raw.accounts?.find(account=>account.id===row.accountId)?.profileId).length,now=Date.now(),freshness={};
        for(const profileId of ['peter','maddie','joint']){const accounts=(raw.accounts||[]).filter(account=>account.profileId===profileId),itemIds=new Set(accounts.map(account=>account.itemId).filter(Boolean)),items=(raw.items||[]).filter(item=>itemIds.has(item.id)),validSyncs=items.map(item=>Date.parse(item.lastSync||'')).filter(Number.isFinite),latest=validSyncs.length?new Date(Math.max(...validSyncs)).toISOString():null,staleProviderCount=items.filter(item=>item.error||!item.lastSync||now-Date.parse(item.lastSync)>86_400_000).length,failedProviderCount=items.filter(item=>!!item.error).length;freshness[profileId]={status:failedProviderCount?'needs-attention':staleProviderCount?'stale':items.length?'current':accounts.length?'manual-only':'no-connected-accounts',accountCount:accounts.length,providerCount:items.length,staleProviderCount,failedProviderCount,lastSuccessfulSync:latest};}
        freshness.combined={status:Object.values(freshness).some(row=>row.status==='needs-attention')?'needs-attention':Object.values(freshness).some(row=>row.status==='stale')?'stale':Object.values(freshness).some(row=>row.status==='current')?'current':'no-connected-provider',accountCount:(raw.accounts||[]).length,providerCount:new Set((raw.accounts||[]).map(account=>account.itemId).filter(Boolean)).size,staleProviderCount:Object.values(freshness).reduce((sum,row)=>sum+row.staleProviderCount,0),failedProviderCount:Object.values(freshness).reduce((sum,row)=>sum+row.failedProviderCount,0),lastSuccessfulSync:Object.values(freshness).map(row=>row.lastSuccessfulSync).filter(Boolean).sort().at(-1)||null};
        let monthlySeries=[];
        if(url.searchParams.get('series')==='true'){
          const monthKeys=[];for(let offset=11;offset>=0;offset--){const [year,number]=month.split('-').map(Number),date=new Date(Date.UTC(year,number-1-offset,1));monthKeys.push(`${date.getUTCFullYear()}-${String(date.getUTCMonth()+1).padStart(2,'0')}`);}
          monthlySeries=await Promise.all(monthKeys.map(async key=>{const byProfile={};for(const profileId of ['peter','maddie','joint']){const summary=await repository.queryMonthSummary(key,profileId);byProfile[profileId]=summary.transactionCount?{income:summary.current.income,spending:summary.current.spend}:null;}const observed=['peter','maddie','joint'].filter(id=>byProfile[id]),known=observed.length===3;return{month:key,profiles:byProfile,household:observed.length?{income:observed.reduce((total,id)=>addSafeCents(total,byProfile[id].income,'Monthly observed household income'),0),spending:observed.reduce((total,id)=>addSafeCents(total,byProfile[id].spending,'Monthly observed household spending'),0),coverage:known?'all-profiles-observed':'partial-observed',unknownProfiles:['peter','maddie','joint'].filter(id=>!byProfile[id])}:null};}));
        }
        return response({month,revision:Number.isSafeInteger(raw.revision)?raw.revision:0,profiles,household,categories:Object.values(categoryComparison).sort((a,b)=>a.name.localeCompare(b.name)),monthlySeries,freshness,ownershipReview:{unassignedAccounts,unassignedTransactions,actualIncome:unassignedIncome,actualSpending:unassignedSpending}});
      }
      if(request.method==='GET'&&typeof repository.readDashboard==='function'&&['/api/health','/api/state','/api/transactions','/api/month-summary','/api/scenarios','/api/sync-status'].includes(path)){
        const viewProfile=requestedViewProfile(url);let state;if(path==='/api/state'){let dashboard=(await repository.readDashboard()).state;if(viewProfile!=='combined'&&!Array.isArray(dashboard.transactions)&&typeof repository.read==='function')dashboard=(await repository.read()).state;state=stateForProfile(dashboard,viewProfile);}else state=await repository.readIdentity();
        if(!hasHouseholdAccess(state,user,env))return response({error:'This dashboard belongs to another account.'},403);
        if(path==='/api/health')return response({codeVersion:typeof BUILD_ID==='string'?BUILD_ID:'unversioned',schemaVersion:Number.isInteger(repository.schemaVersion)?repository.schemaVersion:Number.isInteger(state.version)?state.version:null,configurationReady:ready(env),localOnly:!!env.LOCAL_ONLY,lastSync:state.lastSync||null});
        if(path==='/api/state'){const publicData=await publicState(state,env);if(typeof repository.reviewCount==='function')publicData.reviewCount=await repository.reviewCount(viewProfile);return response(publicData);}
        if(path==='/api/transactions'){
          const query=url.searchParams,page=Number(query.get('page')||1),limit=Math.min(100,Math.max(1,Number(query.get('limit')||50))),search=(query.get('search')||'').slice(0,120),category=query.get('category')||'',accountId=query.get('account')||'',from=query.get('from')||'',to=query.get('to')||'',review=query.get('review')==='true',reason=(query.get('reason')||'').slice(0,120);
          if(!Number.isSafeInteger(page)||page<1||!Number.isSafeInteger(limit)||from&&!validDateOnly(from)||to&&!validDateOnly(to))throw apiError('Choose a valid transaction page and date range.');if(from&&to&&from>to)throw apiError('Start date must be on or before end date.');
          return response(await repository.queryTransactions({page,limit,search,category,accountId,from,to,review,reason,viewProfile}));
        }
        if(path==='/api/month-summary'){
          const month=url.searchParams.get('month')||monthInReportingZone();if(!validMonth(month))throw apiError('Choose a valid reporting month.');
          return response(await repository.queryMonthSummary(month,viewProfile));
        }
        if(path==='/api/sync-status')return response({job:await syncStatus(env)});
        return response({scenarios:(await repository.readScenarios()).filter(row=>viewProfile==='combined'||row.profileId===viewProfile)});
      }
      const budgetEdit=['/api/budget','/api/budget-reset','/api/income-plan','/api/income-plan-reset','/api/budget-outlook','/api/scenario-budget','/api/category-create','/api/category-update','/api/budget-history-revert','/api/budget-stop-future'].includes(path)&&request.method==='POST'&&typeof repository.readBudgetState==='function',ownerEdit=['/api/manual-account','/api/account-update','/api/account-ownership-undo','/api/holding-owner','/api/goal','/api/goal-projection','/api/goal-allocations','/api/goal-allocation-undo','/api/scenario-calculate','/api/scenario','/api/scenario-goal','/api/scenario-budget','/api/property','/api/mortgage','/api/mortgage-projection','/api/balance-snapshot'].includes(path)&&typeof repository.readOwnerState==='function';
      let budgetTarget='peter';if(budgetEdit){try{const candidate=await request.clone().json();if(candidate.profileId!==undefined)budgetTarget=normalizeProfileId(candidate.profileId);}catch{}}
      const { state, storageSchemaVersion } = budgetEdit?{state:(await repository.readBudgetState(budgetTarget)).state,storageSchemaVersion:repository.schemaVersion}:ownerEdit?{state:(await repository.readOwnerState()).state,storageSchemaVersion:repository.schemaVersion}:await readState(env);
      if (!hasHouseholdAccess(state,user,env)) return response({ error: 'This dashboard belongs to another account.' }, 403);
      if (path === '/api/health' && request.method === 'GET') return response({ codeVersion: typeof BUILD_ID === 'string' ? BUILD_ID : 'unversioned', schemaVersion: Number.isInteger(storageSchemaVersion) ? storageSchemaVersion : Number.isInteger(state.version) ? state.version : null, configurationReady: ready(env), localOnly: !!env.LOCAL_ONLY, lastSync: state.lastSync || null });
      if(path==='/api/account-ownership-preview'&&request.method==='GET'){
        const accountId=url.searchParams.get('id'),rawTarget=url.searchParams.get('target');let targetProfile=null;try{targetProfile=rawTarget?normalizeProfileId(rawTarget):null;}catch{throw apiError('Choose Peter, Maddie, Joint, or Needs ownership review.');}const account=state.accounts.find(row=>row.id===accountId);if(!account)throw apiError('Account not found.',404);
        const inheritedTransactions=(state.transactions||[]).filter(row=>row.accountId===accountId&&!row.profileId).length,overriddenTransactions=(state.transactions||[]).filter(row=>row.accountId===accountId&&row.profileId).length,inheritedHoldings=(state.holdings||[]).filter(row=>row.accountId===accountId&&!row.profileId).length,overriddenHoldings=(state.holdings||[]).filter(row=>row.accountId===accountId&&row.profileId).length,plan=accountOwnershipPlan(state,accountId,targetProfile);
        return response({accountId,from:account.profileId??null,to:targetProfile,inheritedTransactions,overriddenTransactions,inheritedHoldings,overriddenHoldings,dependencies:plan.dependencies,blockers:plan.blockers,revision:state.revision||0});
      }
      if (['/api/link-token', '/api/exchange-token', '/api/sync', '/api/scheduled-sync', '/api/sync-status', '/api/disconnect', '/api/delete-history'].includes(path) && !ready(env)) return response({ error: 'Bank connections are disabled. Import CSV files for local-only operation.' }, 503);
      const budgetMutationResponse=await handleBudgetMutationRoute({request,path,env,user,state,repository,response,apiError,body,categoryCatalog,budgetTemplates,monthInReportingZone,budgetActualsFromRows,budgetActuals,mutateBudget,mutateTransactions,mutateWithReplay,findOperationReplay,checkRevision,budgetMonthKey,resolveBudget,resolveIncomePlan,validMonth,validateBudgetSchedule,monthlyBudgetAmount,normalizeCategory,CATEGORIES});
      if(budgetMutationResponse)return budgetMutationResponse;
      if(path==='/api/transaction-split'&&request.method==='GET'){
        const transactionId=url.searchParams.get('transactionId'),parent=state.transactions.find(row=>row.id===transactionId);if(!parent)throw apiError('Transaction not found.',404);
        const split=(state.transactionSplits||[]).find(row=>row.transactionId===transactionId)||null,history=[...(state.transactionSplitHistory||[])].reverse().find(row=>row.transactionId===transactionId)||null;return response({transactionId,split,history,status:split&&(split.parentAmount!==parent.amount||split.parentDate!==parent.date||split.parentAccountId!==parent.accountId||split.parentCurrency!==parent.currency)?'needs-review':split?'current':'unsplit'});
      }
      if(path==='/api/transaction-split'&&request.method==='POST'){
        const input=await body(request),replay=await findOperationReplay(env,state,'transaction-split',input);if(replay.found)return response(replay.response);
        const parent=state.transactions.find(row=>row.id===input.transactionId);if(!parent)throw apiError('Transaction not found.',404);
        const existing=(state.transactionSplits||[]).find(row=>row.transactionId===parent.id)||null;let next=null;
        if(input.action==='undo'){
          const history=(state.transactionSplitHistory||[]).find(row=>row.id===input.historyId&&row.transactionId===parent.id);if(!history)throw apiError('Split history entry not found.',404);
          if(JSON.stringify(existing)!==JSON.stringify(history.after))throw apiError('This split changed after that edit. Review the current split before undoing it.',409);next=history.before;
        }else{
          if(parent.pending)throw apiError('Wait until this transaction is posted before splitting it.');
          try{next={id:crypto.randomUUID(),transactionId:parent.id,parentAmount:parent.amount,parentDate:parent.date,parentAccountId:parent.accountId,parentCurrency:parent.currency,allocations:validateTransactionSplit(parent,input.allocations,categoryCatalog(state).filter(category=>isTransactionCategory(category,state.budgetItemSettings))),updatedAt:new Date().toISOString(),needsReview:false};}catch(error){throw apiError(error.message);}
        }
        const mutation=await mutateWithReplay(env,'transaction-split',input,s=>{checkRevision(s,input);s.transactionSplits||=[];s.transactionSplitHistory||=[];const current=s.transactionSplits.findIndex(row=>row.transactionId===parent.id),before=current>=0?structuredClone(s.transactionSplits[current]):null;if(current>=0)s.transactionSplits.splice(current,1);if(next)s.transactionSplits.push(next);s.transactionSplitHistory.push({id:crypto.randomUUID(),transactionId:parent.id,before,after:next?structuredClone(next):null,revision:(s.revision||0)+1,createdAt:new Date().toISOString()});s.owner=user;},(s,revision)=>({ok:true,revision,split:next}),null,'owner');return response(mutation.result);
      }
      if(path==='/api/transaction-reimbursement-candidates'&&request.method==='GET'){
        const purchase=state.transactions.find(row=>row.id===url.searchParams.get('purchaseId'));if(!purchase||purchase.pending||purchase.amount<=0||purchase.currency!=='USD')throw apiError('Choose a posted USD purchase.',404);
        const search=String(url.searchParams.get('search')||'').trim().toLocaleLowerCase('en-US').slice(0,100),page=Number(url.searchParams.get('page')||1);if(!Number.isSafeInteger(page)||page<1||page>10000)throw apiError('Choose a valid reimbursement page.');
        const rows=state.transactions.filter(row=>row.id!==purchase.id&&!row.pending&&row.currency==='USD'&&row.amount<0&&(!search||String(row.merchant||'').toLocaleLowerCase('en-US').includes(search)||String(row.date||'').includes(search))).sort((a,b)=>b.date.localeCompare(a.date)||a.id.localeCompare(b.id));
        return response({transactions:rows.slice((page-1)*50,page*50).map(row=>({id:row.id,merchant:row.merchant,date:row.date,amount:row.amount})),total:rows.length,page,limit:50});
      }
      if(path==='/api/transaction-reimbursement'&&request.method==='GET'){
        const purchaseId=url.searchParams.get('purchaseId');if(!purchaseId)throw apiError('Choose a purchase.');
        const links=(state.transactionReimbursements||[]).filter(row=>row.reimbursesTransactionId===purchaseId).map(row=>{const refund=state.transactions.find(value=>value.id===row.transactionId);return{...row,status:reimbursementReview(state,row),refund:refund?{merchant:refund.merchant,date:refund.date,amount:refund.amount}:null};});return response({links});
      }
      if(path==='/api/transaction-reimbursement'&&request.method==='POST'){
        const input=await body(request),replay=await findOperationReplay(env,state,'transaction-reimbursement',input);if(replay.found)return response(replay.response);
        if(input.action==='unlink'){
          if(input.confirmed!==true||typeof input.id!=='string')throw apiError('Confirm the reimbursement link to remove.');
          const mutation=await mutateWithReplay(env,'transaction-reimbursement',input,s=>{checkRevision(s,input);const link=(s.transactionReimbursements||[]).find(row=>row.id===input.id&&row.status!=='unlinked');if(!link)throw apiError('Active reimbursement link not found.',404);link.status='unlinked';link.unlinkedAt=new Date().toISOString();s.owner=user;},(s,revision)=>({ok:true,revision,unlinked:input.id}),null,'owner');return response(mutation.result);
        }
        const refund=state.transactions.find(row=>row.id===input.transactionId),purchase=state.transactions.find(row=>row.id===input.reimbursesTransactionId);if(!refund||!purchase||refund.id===purchase.id||refund.pending||purchase.pending||input.confirmed!==true||!Number.isSafeInteger(input.amount)||input.amount<=0||refund.amount>=0||purchase.amount<=0||refund.currency!=='USD'||purchase.currency!=='USD')throw apiError('Choose and confirm a posted negative USD reimbursement and positive USD purchase.');const refundOwner=effectiveTransactionProfile(refund,state.accounts.find(account=>account.id===refund.accountId)),purchaseOwner=effectiveTransactionProfile(purchase,state.accounts.find(account=>account.id===purchase.accountId));if(refundOwner!==purchaseOwner)throw apiError('A reimbursement and its purchase must belong to the same profile. Reassign one transaction first.');
        const observed=row=>({amount:row.amount,date:row.date,accountId:row.accountId,currency:row.currency});
        const relation={id:crypto.randomUUID(),transactionId:refund.id,reimbursesTransactionId:purchase.id,amount:input.amount,observedRefund:observed(refund),observedPurchase:observed(purchase),confirmedAt:new Date().toISOString(),status:'user-confirmed'};
        const mutation=await mutateWithReplay(env,'transaction-reimbursement',input,s=>{checkRevision(s,input);s.transactionReimbursements||=[];const active=s.transactionReimbursements.filter(row=>row.status!=='unlinked');if(active.some(row=>row.transactionId===refund.id&&row.reimbursesTransactionId===purchase.id))throw apiError('This reimbursement is already linked to that purchase.',409);const refundUsed=active.filter(row=>row.transactionId===refund.id).reduce((sum,row)=>sum+row.amount,0),purchaseUsed=active.filter(row=>row.reimbursesTransactionId===purchase.id).reduce((sum,row)=>sum+row.amount,0);if(input.amount>Math.min(-refund.amount-refundUsed,purchase.amount-purchaseUsed))throw apiError('The reimbursement amount exceeds the unlinked balance of the refund or purchase.',409);s.transactionReimbursements.push(relation);s.owner=user;},(s,revision)=>({ok:true,revision,reimbursement:relation}),null,'owner');return response(mutation.result);
      }
      if(path==='/api/commitments'&&request.method==='GET'){
        const from=url.searchParams.get('from')||new Date().toISOString().slice(0,10),to=url.searchParams.get('to')||new Date(Date.now()+90*86400000).toISOString().slice(0,10);if(!validDateOnly(from)||!validDateOnly(to)||from>to)throw apiError('Choose a valid commitment calendar range.');
        const viewProfile=requestedViewProfile(url),scoped=stateForProfile(state,viewProfile);return response({commitments:scoped.commitments||[],forecast:commitmentForecast(scoped.commitments||[],from,to,scoped.commitmentMatches||[],scoped.transactions||[]),matches:(scoped.commitmentMatches||[]).filter(row=>row.status==='user-confirmed'),from,to,revision:state.revision||0});
      }
      if(path==='/api/commitments'&&request.method==='POST'){
        const input=await body(request),replay=await findOperationReplay(env,state,'commitments',input);if(replay.found)return response(replay.response);let saved;
        if(input.action==='cancel'){
          if(typeof input.id!=='string')throw apiError('Choose a commitment to cancel.');
        }else{try{saved=validateCommitment(input.commitment);}catch(error){throw apiError(error.message);}if(input.profileId!==undefined&&!['peter','maddie','joint'].includes(input.profileId))throw apiError('Choose Peter, Maddie, or Joint for this commitment.');if(saved.accountId&&!state.accounts.some(row=>row.id===saved.accountId))throw apiError('Choose an existing account or leave the account unassigned.');}
        const mutation=await mutateWithReplay(env,'commitments',input,s=>{checkRevision(s,input);s.commitments||=[];if(input.action==='cancel'){const row=s.commitments.find(value=>value.id===input.id);if(!row)throw apiError('Commitment not found.',404);if(row.status==='cancelled')throw apiError('This commitment is already cancelled.',409);row.status='cancelled';row.cancelledAt=new Date().toISOString();row.cancelledFrom=dateInReportingZone();saved=row;}else{const index=s.commitments.findIndex(row=>row.id===input.commitment?.id);if(input.commitment?.id&&index<0)throw apiError('Commitment not found.',404);const owner=input.profileId??input.commitment.profileId??s.commitments[index]?.profileId;if(!owner)throw apiError('Choose Peter, Maddie, or Joint for this commitment.');if(!['peter','maddie','joint'].includes(owner))throw apiError('Choose Peter, Maddie, or Joint for this commitment.');if(saved.accountId){const account=s.accounts.find(row=>row.id===saved.accountId);if(!account?.profileId||account.profileId!==owner)throw apiError('Assign the linked account to the same profile as this commitment first.');}if(index>=0&&s.commitments[index].profileId!==owner)for(const match of (s.commitmentMatches||[]).filter(row=>row.commitmentId===s.commitments[index].id&&row.status!=='unlinked')){const transaction=s.transactions.find(row=>row.id===match.transactionId),transactionOwner=transaction&&effectiveTransactionProfile(transaction,s.accounts.find(account=>account.id===transaction.accountId));if(transactionOwner!==owner)throw apiError('Reassign or unlink this commitment’s reviewed payment before changing its profile.',409);}saved={...saved,profileId:owner,id:input.commitment.id||crypto.randomUUID(),createdAt:input.commitment.createdAt||new Date().toISOString(),updatedAt:new Date().toISOString(),status:'active'};if(index>=0)s.commitments[index]=saved;else s.commitments.push(saved);}s.owner=user;},(s,revision)=>({ok:true,revision,commitment:saved}),null,'owner');return response(mutation.result);
      }
      if(path==='/api/commitment-match'&&request.method==='POST'){
        const input=await body(request),replay=await findOperationReplay(env,state,'commitment-match',input);if(replay.found)return response(replay.response);
        if(input.action==='unlink'){
          if(input.confirmed!==true||typeof input.commitmentId!=='string'||typeof input.dueDate!=='string')throw apiError('Confirm the payment link to remove.');
          const unlinked=await mutateWithReplay(env,'commitment-match',input,s=>{checkRevision(s,input);const link=(s.commitmentMatches||[]).find(row=>row.commitmentId===input.commitmentId&&row.dueDate===input.dueDate&&row.status==='user-confirmed');if(!link)throw apiError('Active payment link not found.',404);link.status='unlinked';link.unlinkedAt=new Date().toISOString();s.owner=user;},(s,revision)=>({ok:true,revision,unlinked:{commitmentId:input.commitmentId,dueDate:input.dueDate}}),null,'owner');
          return response(unlinked.result);
        }
        const commitment=(state.commitments||[]).find(row=>row.id===input.commitmentId&&row.status==='active'),transaction=state.transactions.find(row=>row.id===input.transactionId);if(!commitment)throw apiError('Active commitment not found.',404);let match;try{match=confirmCommitmentMatch(commitment,transaction,{confirmed:input.confirmed===true,dueDate:input.dueDate});}catch(error){throw apiError(error.message);}const transactionProfile=effectiveTransactionProfile(transaction,state.accounts.find(account=>account.id===transaction.accountId));if(commitment.profileId&&transactionProfile!==commitment.profileId)throw apiError('Assign this transaction to the commitment’s profile before matching the payment.');
        const mutation=await mutateWithReplay(env,'commitment-match',input,s=>{checkRevision(s,input);s.commitmentMatches||=[];if(s.commitmentMatches.some(row=>row.status!=='unlinked'&&(row.commitmentId===match.commitmentId&&row.dueDate===match.dueDate||row.transactionId===match.transactionId)))throw apiError('This payment or commitment date is already matched. Review the existing match first.',409);s.commitmentMatches.push(match);s.owner=user;},(s,revision)=>({ok:true,revision,match}),null,'owner');return response(mutation.result);
      }
      if (path === '/api/state' && request.method === 'GET') return response(await publicState(state, env));
      if(path==='/api/sync-status'&&request.method==='GET')return response({job:await syncStatus(env)});
      if(path==='/api/category-rules'&&request.method==='GET'){
        const viewProfile=requestedViewProfile(url),rules=categoryRulesForState(state).filter(rule=>viewProfile==='combined'||!rule.profileId||rule.profileId===viewProfile);
        return response({rules,revision:Number.isSafeInteger(state.revision)?state.revision:0,defaultsVersion:state.categoryRuleDefaultsVersion||0});
      }
      if(path==='/api/category-rules'&&request.method==='POST'){
        const input=await body(request),action=input.action==='delete'?'delete':'save',replay=await findOperationReplay(env,state,'category-rules',input);if(replay.found)return response(replay.response);
        const existing=action==='delete'||input.id?(state.categoryRules||[]).find(rule=>rule.id===input.id)||null:null;
        if((action==='delete'||input.id)&&!existing)throw apiError('Category rule not found.',404);
        const normalized=action==='save'?normalizeCategoryRule(state,input,existing):null;let savedRule=null;
        const mutation=await mutateWithReplay(env,'category-rules',input,s=>{checkRevision(s,input);seedRules(s);s.categoryRules||=[];const live=input.id?s.categoryRules.find(rule=>rule.id===input.id)||null:null;if(input.id&&!live)throw apiError('Category rule not found.',404);if(action==='delete')s.categoryRules=s.categoryRules.filter(rule=>rule.id!==input.id);else{savedRule={...(live||{}),...normalized,id:live?.id||crypto.randomUUID(),createdAt:live?.createdAt||new Date().toISOString(),updatedAt:new Date().toISOString(),enabled:input.enabled!==false};if(live)Object.assign(live,savedRule);else s.categoryRules.push(savedRule);}reconcileTransactionAutomation(s);},(s,revision)=>({ok:true,revision,rule:savedRule,reviewCount:(s.transactions||[]).filter(transaction=>transaction.review===true).length}),null);
        return response(mutation.result);
      }
      if(path==='/api/transactions'&&request.method==='GET'){
        const query=url.searchParams,page=Number(query.get('page')||1),limit=Math.min(100,Math.max(1,Number(query.get('limit')||50))),search=(query.get('search')||'').slice(0,120).toLocaleLowerCase('en-US'),category=query.get('category')||'',accountId=query.get('account')||'',from=query.get('from')||'',to=query.get('to')||'',review=query.get('review')==='true',reason=(query.get('reason')||'').slice(0,120);
        if(!Number.isSafeInteger(page)||page<1||!Number.isSafeInteger(limit)||from&&!validDateOnly(from)||to&&!validDateOnly(to))throw apiError('Choose a valid transaction page and date range.');if(from&&to&&from>to)throw apiError('Start date must be on or before end date.');
        const matches=state.transactions.filter(t=>(!search||String(t.merchant||'').toLocaleLowerCase('en-US').includes(search))&&(!category||transactionMatchesCategory(t,category))&&(!accountId||t.accountId===accountId)&&(!from||t.date>=from)&&(!to||t.date<=to)&&(!review||needsReviewTransaction(t))&&(!reason||reviewReasonLabel(t)===reason)).sort((a,b)=>b.date.localeCompare(a.date)||a.id.localeCompare(b.id));
        return response({page,limit,total:matches.length,transactions:matches.slice((page-1)*limit,page*limit),revision:state.revision});
      }
      if(path==='/api/annual-income'&&request.method==='POST'){
        const input=await body(request),year=String(input.year||''),profileId=input.profileId;
        if(!/^\d{4}$/.test(year)||Number(year)<1900||Number(year)>2100)throw apiError('Choose a valid calendar year.');
        if(!['combined','peter','maddie','joint'].includes(profileId))throw apiError('Choose Household, Peter, Maddie, or Joint for this annual amount.');
        if(input.amount!==null&&(!Number.isSafeInteger(input.amount)||input.amount<0||input.amount>10000000000))throw apiError('Enter a non-negative annual amount up to $100,000,000.');
        if(!Number.isSafeInteger(input.revision))throw apiError('Refresh this dashboard before saving annual income.',409);
        let record=null;const mutation=await mutateWithReplay(env,'annual-income',input,s=>{checkRevision(s,input);s.annualIncomeRecords||=[];const index=s.annualIncomeRecords.findIndex(row=>String(row.year)===year&&row.profileId===profileId);if(input.amount===null){if(index>=0)s.annualIncomeRecords.splice(index,1);}else{record={year,profileId,amount:input.amount,updatedAt:new Date().toISOString()};if(index>=0)s.annualIncomeRecords[index]=record;else s.annualIncomeRecords.push(record);}s.owner=user;},(s,revision)=>({ok:true,revision,record}),null,'owner');return response(mutation.result);
      }
      if(path==='/api/annual-gross-income'&&request.method==='POST'){
        const input=await body(request),year=String(input.year||''),profileId=input.profileId;
        if(!/^\d{4}$/.test(year)||Number(year)<1900||Number(year)>2100)throw apiError('Choose a valid calendar year.');
        if(!['combined','peter','maddie','joint'].includes(profileId))throw apiError('Choose Household, Peter, Maddie, or Joint for this annual amount.');
        if(input.amount!==null&&(!Number.isSafeInteger(input.amount)||input.amount<0||input.amount>10000000000))throw apiError('Enter a non-negative annual amount up to $100,000,000.');
        if(!Number.isSafeInteger(input.revision))throw apiError('Refresh this dashboard before saving annual income.',409);
        let record=null;const mutation=await mutateWithReplay(env,'annual-gross-income',input,s=>{checkRevision(s,input);s.annualGrossIncomeRecords||=[];const index=s.annualGrossIncomeRecords.findIndex(row=>String(row.year)===year&&row.profileId===profileId);if(input.amount===null){if(index>=0)s.annualGrossIncomeRecords.splice(index,1);}else{record={year,profileId,amount:input.amount,updatedAt:new Date().toISOString()};if(index>=0)s.annualGrossIncomeRecords[index]=record;else s.annualGrossIncomeRecords.push(record);}s.owner=user;},(s,revision)=>({ok:true,revision,record}),null,'owner');return response(mutation.result);
      }
      if(path==='/api/balance-snapshot'&&request.method==='POST'){
        const input=await body(request),date=dateInReportingZone(new Date()),viewProfile=input.viewProfile||'combined';if(!['combined','peter','maddie','joint'].includes(viewProfile))throw apiError('Choose Combined Budget, Peter, Maddie, or Joint for this snapshot.');if(!Number.isSafeInteger(input.revision))throw apiError('Refresh this dashboard before recording a balance snapshot.',409);
        const existing=(state.balanceSheetSnapshots||[]).find(snapshot=>snapshot.date===date&&(snapshot.viewProfile||'combined')===viewProfile);if(existing)return response({ok:true,existing:true,snapshot:existing,revision:state.revision||0});
        const snapshot=buildBalanceSnapshot(state,viewProfile,date,'manual');
        const saved=await mutateOwner(env,s=>{checkRevision(s,input);s.balanceSheetSnapshots||=[];if(!s.balanceSheetSnapshots.some(row=>row.date===date&&(row.viewProfile||'combined')===viewProfile))s.balanceSheetSnapshots.push(snapshot);});return response({ok:true,existing:false,snapshot,revision:saved.revision});
      }
      if(path==='/api/scenario-calculate'&&request.method==='POST'){
        const input=await body(request),scenarioInput=input.input||{},linkedGoalId=input.linkedGoalId||scenarioInput.linkedGoalId||null,asOf=new Date(),{snapshot}=scenarioFunding(state,linkedGoalId,asOf),result=calculateHomeScenario(scenarioInput,snapshot);
        if(!result.available)throw apiError(result.error||'Scenario inputs are incomplete.');return response({result,calculationVersion:SCENARIO_CALCULATION_VERSION});
      }
      if(path==='/api/scenario'&&request.method==='POST'){
        const input=await body(request);if(!Number.isSafeInteger(input.revision))throw apiError('Refresh this dashboard before saving a scenario.',409);
        if(input.action==='archive'||input.action==='restore'||input.action==='rename'||input.action==='duplicate'){
          let scenario;const mutation=await mutateWithReplay(env,'scenario',input,s=>{checkRevision(s,input);s.scenarios||=[];const existing=s.scenarios.find(row=>row.id===input.id);if(!existing)throw apiError('Scenario not found.',404);if(input.action==='rename'){const name=typeof input.name==='string'?input.name.trim():'';if(!name||name.length>100)throw apiError('Enter a scenario name up to 100 characters.');existing.name=name;existing.updatedAt=new Date().toISOString();scenario=existing;}else if(input.action==='archive'||input.action==='restore'){existing.archivedAt=input.action==='archive'?existing.archivedAt||new Date().toISOString():null;existing.updatedAt=new Date().toISOString();scenario=existing;}else{scenario={...existing,id:crypto.randomUUID(),profileId:existing.profileId??null,name:(typeof input.name==='string'&&input.name.trim()?input.name.trim():existing.name+' copy').slice(0,100),createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),version:1,versions:[],archivedAt:null};s.scenarios.push(scenario);}},(s,revision)=>({ok:true,revision,scenario}),null,'owner');return response(mutation.result);
        }
        const scenarioInput=input.input||{},validation=validateScenarioInput(scenarioInput);if(validation)throw apiError(validation);const existingScenario=input.id?(state.scenarios||[]).find(row=>row.id===input.id):null,targetProfile=input.profileId??existingScenario?.profileId;if(!['peter','maddie','joint'].includes(targetProfile))throw apiError('Choose Peter, Maddie, or Joint for this scenario.');const goalId=input.linkedGoalId||scenarioInput.linkedGoalId||null,linkedGoal=goalId?(state.goals||[]).find(row=>row.id===goalId&&!row.archivedAt):null;if(goalId&&(!linkedGoal||linkedGoal.profileId!==targetProfile))throw apiError('Link a goal owned by the same profile as this scenario.');const asOf=new Date(),{snapshot:fundingSnapshot}=scenarioFunding(state,goalId,asOf),result=calculateHomeScenario(scenarioInput,fundingSnapshot);if(!result.available)throw apiError(result.error||'Scenario inputs are incomplete.');
        let savedScenario;const mutation=await mutateWithReplay(env,'scenario',input,s=>{checkRevision(s,input);s.scenarios||=[];const existing=input.id?s.scenarios.find(row=>row.id===input.id):null;if(input.id&&!existing)throw apiError('Scenario not found.',404);const now=new Date().toISOString(),versions=[...(existing?.versions||[])];if(existing)versions.push({version:existing.version||1,inputs:existing.inputs,fundingSnapshot:existing.fundingSnapshot,result:existing.result,calculationVersion:existing.calculationVersion,savedAt:existing.updatedAt});savedScenario={...(existing||{}),id:existing?.id||crypto.randomUUID(),name:scenarioInput.name.trim(),profileId:targetProfile,inputs:{...scenarioInput,linkedGoalId:goalId},linkedGoalId:goalId,fundingSnapshot,result,inputVersion:1,version:(existing?.version||0)+1,versions,calculationVersion:SCENARIO_CALCULATION_VERSION,createdAt:existing?.createdAt||now,updatedAt:now,archivedAt:null};if(existing)Object.assign(existing,savedScenario);else s.scenarios.push(savedScenario);s.owner=user;},(s,revision)=>({ok:true,revision,scenario:savedScenario}),null,'owner');return response(mutation.result);
      }
      if(path==='/api/scenario-goal'&&request.method==='POST'){
        const input=await body(request);if(!Number.isSafeInteger(input.revision))throw apiError('Refresh this dashboard before linking a goal.',409);const scenario=(state.scenarios||[]).find(row=>row.id===input.scenarioId&&!row.archivedAt);if(!scenario)throw apiError('Scenario not found.',404);
        requireCompleteSavedScenario(scenario);
        if(!validDateOnly(scenario.inputs.targetDate))throw apiError('Add a target date to the scenario before creating a savings goal.');if(!Number.isSafeInteger(scenario.result.allInAcquisitionFunding)||scenario.result.allInAcquisitionFunding>100_000_000_000)throw apiError('The scenario target is above the supported savings-goal limit.');let goalId;
        const mutation=await mutateWithReplay(env,'scenario-goal',input,s=>{checkRevision(s,input);const live=s.scenarios.find(row=>row.id===scenario.id&&!row.archivedAt);if(!live)throw apiError('Scenario is no longer active.',409);s.goals||=[];const goal=live.linkedGoalId?s.goals.find(row=>row.id===live.linkedGoalId&&!row.archivedAt):null;if(input.action==='update'){if(!goal)throw apiError('This scenario has no active linked goal.',409);goal.target=live.result.allInAcquisitionFunding;goal.targetDate=live.inputs.targetDate;goal.updatedAt=new Date().toISOString();goalId=goal.id;}else{if(goal)throw apiError('This scenario already has a linked goal. Use update to propose its new target.',409);const now=new Date().toISOString();const created={id:crypto.randomUUID(),name:(live.name+' down payment').slice(0,100),profileId:live.profileId??null,target:live.result.allInAcquisitionFunding,targetDate:live.inputs.targetDate,priority:100,monthlyContribution:0,apyBps:0,apyAsOf:null,createdAt:now,updatedAt:now,archivedAt:null};s.goals.push(created);live.linkedGoalId=created.id;live.inputs.linkedGoalId=created.id;goalId=created.id;}live.updatedAt=new Date().toISOString();},(s,revision)=>({ok:true,revision,goalId}),null,'owner');return response(mutation.result);
      }
      if(path==='/api/scenario-budget'&&request.method==='POST'){
        const input=await body(request);if(!Number.isSafeInteger(input.revision))throw apiError('Refresh this dashboard before creating a budget.',409);const scenario=(state.scenarios||[]).find(row=>row.id===input.scenarioId&&!row.archivedAt);if(!scenario)throw apiError('Scenario not found.',404);if(!['peter','maddie','joint'].includes(input.profileId)||input.profileId!==scenario.profileId)throw apiError('Switch to the scenario’s profile before applying it to a budget.');requireCompleteSavedScenario(scenario);const amount=scenario.result.ownershipOutflow;if(!Number.isSafeInteger(amount)||amount<0||amount>100_000_000)throw apiError('The projected housing outflow is outside the monthly budget limit.');const month=monthInReportingZone(),housing=categoryCatalog(state).find(category=>category.name==='Housing'&&category.kind==='expense'&&!category.archivedAt);if(!housing)throw apiError('Housing budget category is unavailable.');const mutation=await mutateWithReplay(env,'scenario-budget',input,s=>{checkRevision(s,input);s.budgetTemplates=budgetTemplates(s);const index=s.budgetTemplates.findIndex(entry=>entry.categoryId===housing.id&&entry.effectiveFrom===month),template={categoryId:housing.id,amount,effectiveFrom:month};if(index>=0)s.budgetTemplates[index]=template;else s.budgetTemplates.push(template);s.budgets={...(s.budgets||{}),Housing:amount};},(s,revision)=>({ok:true,revision,amount,month}),null,'budget');return response(mutation.result);
      }
      if(path==='/api/property'&&request.method==='POST'){
        const input=await body(request);if(!Number.isSafeInteger(input.revision))throw apiError('Refresh this dashboard before saving a property.',409);
        if(input.action==='archive'||input.action==='restore'){
          const mutation=await mutateWithReplay(env,'property',input,s=>{checkRevision(s,input);const property=s.properties?.find(row=>row.id===input.id);if(!property)throw apiError('Property not found.',404);property.archivedAt=input.action==='archive'?property.archivedAt||new Date().toISOString():null;property.updatedAt=new Date().toISOString();},(s,revision)=>({ok:true,revision}),null,'owner');
          return response(mutation.result);
        }
        const name=typeof input.name==='string'?input.name.trim():'';
        if(!name||name.length>100||input.profileId!==undefined&&input.profileId!==null&&!['peter','maddie','joint'].includes(input.profileId)||input.address!==undefined&&(typeof input.address!=='string'||input.address.length>300)||input.ownershipBps!==undefined&&(!Number.isSafeInteger(input.ownershipBps)||input.ownershipBps<1||input.ownershipBps>10000)||input.valuation!==null&&input.valuation!==undefined&&(!Number.isSafeInteger(input.valuation)||input.valuation<0||input.valuation>100_000_000_000_000)||input.valuation!==null&&input.valuation!==undefined&&(!validDateOnly(input.valuationAsOf)||input.valuationAsOf>dateInReportingZone())||input.valuationSource!==undefined&&!['owner_estimate','appraisal','statement','other'].includes(input.valuationSource))throw apiError('Enter a valid property name, ownership share, and observed valuation.');
        const existingProperty=(state.properties||[]).find(row=>row.id===input.id),targetPropertyProfile=input.profileId===undefined?existingProperty?.profileId??null:input.profileId;if(input.id&&!existingProperty)throw apiError('Property not found.',404);for(const mortgage of (state.mortgages||[]).filter(row=>row.propertyId===input.id&&!row.archivedAt&&row.linkedAccountId)){const liability=state.accounts.find(account=>account.id===mortgage.linkedAccountId);if(!liability||(liability.profileId??null)!==targetPropertyProfile)throw apiError('Assign each linked liability account to the property’s target profile before changing property ownership.',409);}
        let property;const mutation=await mutateWithReplay(env,'property',input,s=>{checkRevision(s,input);s.properties||=[];const existing=input.id?s.properties.find(row=>row.id===input.id):null;if(input.id&&!existing)throw apiError('Property not found.',404);const now=new Date().toISOString();property={...(existing||{}),id:existing?.id||crypto.randomUUID(),name,address:input.address?.trim()||'',ownershipBps:input.ownershipBps??10000,valuation:input.valuation??null,valuationAsOf:input.valuation==null?null:input.valuationAsOf,valuationSource:input.valuation==null?null:input.valuationSource||'owner_estimate',profileId:targetPropertyProfile,createdAt:existing?.createdAt||now,updatedAt:now,archivedAt:null};if(existing)Object.assign(existing,property);else s.properties.push(property);for(const mortgage of s.mortgages||[])if(mortgage.propertyId===property.id)mortgage.profileId=property.profileId;s.owner=user;},(s,revision)=>({ok:true,revision,property}),null,'owner');return response(mutation.result);
      }
      if(path==='/api/mortgage'&&request.method==='POST'){
        const input=await body(request);if(!Number.isSafeInteger(input.revision))throw apiError('Refresh this dashboard before saving a mortgage.',409);
        if(input.action==='archive'||input.action==='restore'){
          const mutation=await mutateWithReplay(env,'mortgage',input,s=>{checkRevision(s,input);const mortgage=s.mortgages?.find(row=>row.id===input.id);if(!mortgage)throw apiError('Mortgage not found.',404);mortgage.archivedAt=input.action==='archive'?mortgage.archivedAt||new Date().toISOString():null;mortgage.updatedAt=new Date().toISOString();},(s,revision)=>({ok:true,revision}),null,'owner');return response(mutation.result);
        }
        const property=(state.properties||[]).find(row=>row.id===input.propertyId&&!row.archivedAt),loanTypes=['fixed','adjustable','interest_only','balloon','heloc','other'],loanType=input.loanType||'fixed',lender=typeof input.lender==='string'?input.lender.trim():'';
        const rate=String(input.annualRatePercent??'');const components=input.components||{};const componentNames=['principalInterest','propertyTax','homeownersInsurance','mortgageInsurance','hoa','otherRequired','extraPrincipal'];
        if(!property||lender.length>100||!loanTypes.includes(loanType)||input.statementBalance!==null&&input.statementBalance!==undefined&&(!Number.isSafeInteger(input.statementBalance)||input.statementBalance<0||input.statementBalance>100_000_000_000_000)||input.statementBalance!==null&&input.statementBalance!==undefined&&(!validDateOnly(input.balanceAsOf)||input.balanceAsOf>dateInReportingZone())||input.originalPrincipal!==null&&input.originalPrincipal!==undefined&&(!Number.isSafeInteger(input.originalPrincipal)||input.originalPrincipal<=0)||input.originationDate!==null&&input.originationDate!==undefined&&!validDateOnly(input.originationDate)||rate.length>16||rate!==''&&(!/^\d{1,3}(?:\.\d{1,8})?$/.test(rate)||Number(rate)>100)||input.termMonths!==null&&input.termMonths!==undefined&&(!Number.isSafeInteger(input.termMonths)||input.termMonths<1||input.termMonths>1200)||componentNames.some(key=>components[key]!==undefined&&components[key]!==null&&(!Number.isSafeInteger(components[key])||components[key]<0))||input.linkedAccountId!==null&&input.linkedAccountId!==undefined&&!state.accounts.some(account=>account.id===input.linkedAccountId&&!account.archivedAt&&['credit','loan','liability','mortgage'].includes(String(account.type||'').toLowerCase()))||input.ownerDebtShareBps!==null&&input.ownerDebtShareBps!==undefined&&(!Number.isSafeInteger(input.ownerDebtShareBps)||input.ownerDebtShareBps<0||input.ownerDebtShareBps>10000))throw apiError('Enter a valid property, loan type, observed balance, terms, payment components, and liability link.');
        if(property.ownershipBps<10000&&input.ownerDebtShareBps==null)throw apiError('For a partially owned property, enter your explicit share of this loan.');if(input.linkedAccountId){const liability=state.accounts.find(account=>account.id===input.linkedAccountId);if(!liability||(liability.profileId??null)!==(property.profileId??null))throw apiError('Assign the linked liability account to the same profile as its property first.');}
        if(input.linkedAccountId&&(state.mortgages||[]).some(mortgage=>mortgage.id!==input.id&&!mortgage.archivedAt&&mortgage.linkedAccountId===input.linkedAccountId))throw apiError('That liability is already linked to another mortgage record.');
        let mortgage,statementChanged=false;const now=new Date().toISOString();const mutation=await mutateWithReplay(env,'mortgage',input,s=>{checkRevision(s,input);s.mortgages||=[];s.mortgageSnapshots||=[];const existing=input.id?s.mortgages.find(row=>row.id===input.id):null;if(input.id&&!existing)throw apiError('Mortgage not found.',404);statementChanged=!existing||existing.statementBalance!==(input.statementBalance??null)||existing.balanceAsOf!==(input.statementBalance==null?null:input.balanceAsOf);mortgage={...(existing||{}),id:existing?.id||crypto.randomUUID(),propertyId:property.id,profileId:property.profileId??null,lender,loanType,linkedAccountId:input.linkedAccountId||null,ownerDebtShareBps:input.ownerDebtShareBps??(property.ownershipBps===10000?10000:null),statementBalance:input.statementBalance??null,balanceAsOf:input.statementBalance==null?null:input.balanceAsOf,originalPrincipal:input.originalPrincipal??null,originationDate:input.originationDate||null,annualRatePercent:rate||null,termMonths:input.termMonths??null,components:Object.fromEntries(componentNames.map(key=>[key,components[key]??null])),taxInsuranceEscrowed:input.taxInsuranceEscrowed===true,createdAt:existing?.createdAt||now,updatedAt:now,archivedAt:null};if(existing)Object.assign(existing,mortgage);else s.mortgages.push(mortgage);if(mortgage.statementBalance!==null&&statementChanged)s.mortgageSnapshots.push({id:crypto.randomUUID(),mortgageId:mortgage.id,balance:mortgage.statementBalance,asOf:mortgage.balanceAsOf,recordedAt:now,source:'manual'});s.owner=user;},(s,revision)=>({ok:true,revision,mortgage}),null,'owner');return response(mutation.result);
      }
      if(path==='/api/mortgage-projection'&&request.method==='POST'){
        const input=await body(request),mortgage=(state.mortgages||[]).find(row=>row.id===input.id&&!row.archivedAt);if(!mortgage)throw apiError('Mortgage not found.',404);
        const base=mortgage.loanType==='fixed'&&mortgage.originalPrincipal!==null&&mortgage.annualRatePercent!==null&&mortgage.termMonths!==null?compareAmortization({principal:mortgage.originalPrincipal,annualRatePercent:mortgage.annualRatePercent,termMonths:mortgage.termMonths,extraPrincipal:input.extraPrincipal??mortgage.components?.extraPrincipal??0}):{available:false,reason:'Projection unavailable for this loan type or incomplete original terms.'};
        const mortgageSummary=summarizeProperties(state.properties||[],state.mortgages||[],state.accounts,state.items||[]).properties.find(property=>property.id===mortgage.propertyId)?.mortgages.find(row=>row.id===mortgage.id);return response({projection:base,statementBalance:mortgage.statementBalance,balanceAsOf:mortgage.balanceAsOf,projectedBalanceAtStatement:mortgageSummary?.projectedBalanceAtStatement??null,balanceVariance:mortgageSummary?.balanceVariance??null,calculationVersion:'fixed-monthly-v1'});
      }
      if(path==='/api/goal'&&request.method==='POST'){
        const input=await body(request),name=typeof input.name==='string'?input.name.trim():'';
        if(!Number.isSafeInteger(input.revision))throw apiError('Refresh this dashboard before saving a goal.',409);
        if(input.action==='archive'){
          const mutation=await mutateWithReplay(env,'goal',input,s=>{checkRevision(s,input);const goal=s.goals?.find(value=>value.id===input.id);if(!goal)throw apiError('Savings goal not found.',404);goal.archivedAt=goal.archivedAt||new Date().toISOString();goal.updatedAt=goal.archivedAt;for(const allocation of s.goalAllocations||[])if(allocation.goalId===goal.id&&allocation.active!==false)allocation.active=false;},(s,revision)=>({ok:true,revision}),null,'owner');
          return response(mutation.result);
        }
        const target=input.target,priority=input.priority??100,monthlyContribution=input.monthlyContribution??0,apyBps=input.apyBps??0,existingGoal=input.id?(state.goals||[]).find(goal=>goal.id===input.id):null,targetProfile=input.profileId??existingGoal?.profileId;if(!['peter','maddie','joint'].includes(targetProfile))throw apiError('Choose Peter, Maddie, or Joint for this savings goal.');
        if(!name||name.length>100||Object.hasOwn(Object.prototype,name)||!Number.isSafeInteger(target)||target<0||target>100_000_000_000||!validDateOnly(input.targetDate)||!Number.isSafeInteger(priority)||priority<0||priority>1000||!Number.isSafeInteger(monthlyContribution)||monthlyContribution<0||monthlyContribution>100_000_000||!Number.isSafeInteger(apyBps)||apyBps<0||apyBps>3000||apyBps>0&&!validDateOnly(input.apyAsOf))throw apiError('Enter a goal name, target, target date, priority, and valid projection assumptions.');
        let savedGoal;
        const mutation=await mutateWithReplay(env,'goal',input,s=>{checkRevision(s,input);s.goals||=[];const existing=input.id?s.goals.find(goal=>goal.id===input.id):null;if(input.id&&!existing)throw apiError('Savings goal not found.',404);if(existing&&existing.profileId!==targetProfile&&(s.goalAllocations||[]).some(row=>row.goalId===existing.id&&row.active!==false))throw apiError('Remove or reassign active cash allocations before changing this goal’s profile.',409);if(existing&&existing.profileId!==targetProfile&&(s.scenarios||[]).some(row=>row.linkedGoalId===existing.id&&row.profileId!==targetProfile&&!row.archivedAt))throw apiError('Update or unlink this goal from its active scenarios before changing its profile.',409);const now=new Date().toISOString();savedGoal={...(existing||{}),id:existing?.id||crypto.randomUUID(),name,target,targetDate:input.targetDate,profileId:targetProfile,priority,monthlyContribution,apyBps,apyAsOf:apyBps?input.apyAsOf:null,createdAt:existing?.createdAt||now,updatedAt:now,archivedAt:null};if(existing)Object.assign(existing,savedGoal);else s.goals.push(savedGoal);s.owner=user;},(s,revision)=>({ok:true,revision,goal:savedGoal,summary:summarizeGoals(s.goals||[],s.goalAllocations||[],s.accounts,s.items,new Date()).goals.find(goal=>goal.id===savedGoal.id)}),null,'owner');
        return response(mutation.result);
      }
      if(path==='/api/goal-projection'&&request.method==='POST'){
        const input=await body(request),goal=(state.goals||[]).find(value=>value.id===input.id&&!value.archivedAt);if(!goal)throw apiError('Savings goal not found.',404);
        return response(summarizeGoals(state.goals||[],state.goalAllocations||[],state.accounts,state.items,new Date()).goals.find(value=>value.id===goal.id));
      }
      if(path==='/api/goal-allocations'&&request.method==='POST'){
        const input=await body(request),goal=(state.goals||[]).find(value=>value.id===input.goalId&&!value.archivedAt),requested=Array.isArray(input.allocations)?input.allocations:[];
        if(!Number.isSafeInteger(input.revision))throw apiError('Refresh this dashboard before changing goal allocations.',409);
        if(!goal||requested.length>50||requested.some(row=>!row||typeof row.accountId!=='string'||!Number.isSafeInteger(row.amount)||row.amount<0||row.amount>100_000_000_000)||new Set(requested.map(row=>row.accountId)).size!==requested.length)throw apiError('Choose an active goal and valid account allocation amounts.');
        const eligible=new Map(eligibleCashAccounts(state.accounts,state.items,new Date()).filter(account=>account.eligible).map(account=>[account.accountId,account.balance]));
        const otherReservations=new Map();for(const allocation of state.goalAllocations||[]){if(allocation.active===false||allocation.goalId===goal.id)continue;const reserved=otherReservations.get(allocation.accountId)||0;otherReservations.set(allocation.accountId,reserved+allocation.amount);}
        for(const row of requested){if(!eligible.has(row.accountId))throw apiError('Goals can use only fresh, included USD cash accounts. Investment, retirement, HSA, credit, archived, stale, and unknown-balance accounts are not eligible.');const account=state.accounts.find(value=>value.id===row.accountId);if(!goal.profileId||!account?.profileId||goal.profileId!==account.profileId)throw apiError('Choose a cash account with a resolved owner matching this goal, or reassign the account first.');const available=eligible.get(row.accountId)-(otherReservations.get(row.accountId)||0);if(row.amount>available)throw apiError('This allocation exceeds the account’s fresh unallocated cash balance.',409);}
        const batchId=crypto.randomUUID(),now=new Date().toISOString();let newIds=[];
        const mutation=await mutateWithReplay(env,'goal-allocations',input,s=>{checkRevision(s,input);const live=s.goals.find(value=>value.id===goal.id&&!value.archivedAt);if(!live)throw apiError('Savings goal is no longer active.',409);for(const row of requested){const account=(s.accounts||[]).find(value=>value.id===row.accountId);if(!live.profileId||!account?.profileId||live.profileId!==account.profileId)throw apiError('Choose a cash account with a resolved owner matching this goal, or reassign the account first.',409);}s.goalAllocations||=[];s.goalAllocationLedger||=[];const before=s.goalAllocations.filter(value=>value.goalId===goal.id&&value.active!==false).map(value=>({...value}));for(const value of s.goalAllocations)if(value.goalId===goal.id&&value.active!==false)value.active=false;const after=requested.map(row=>({id:crypto.randomUUID(),goalId:goal.id,profileId:live.profileId??null,accountId:row.accountId,amount:row.amount,createdAt:now,active:true}));s.goalAllocations.push(...after);newIds=after.map(value=>value.id);s.goalAllocationLedger.push({id:batchId,goalId:goal.id,profileId:live.profileId??null,createdAt:now,before,afterIds:newIds,undoneAt:null});},(s,revision)=>({ok:true,batchId,revision,summary:summarizeGoals(s.goals||[],s.goalAllocations||[],s.accounts,s.items,new Date()).goals.find(value=>value.id===goal.id)}),null,'owner');
        return response(mutation.result);
      }
      if(path==='/api/goal-allocation-undo'&&request.method==='POST'){
        const input=await body(request),replay=await findOperationReplay(env,state,'goal-allocation-undo',input);if(replay.found)return response(replay.response);
        const batch=state.goalAllocationLedger?.find(value=>value.id===input.batchId&&!value.undoneAt);
        if(!Number.isSafeInteger(input.revision))throw apiError('Refresh this dashboard before undoing goal allocations.',409);if(!batch)throw apiError('Goal allocation undo record not found.',404);
        const undoGoal=(state.goals||[]).find(row=>row.id===batch.goalId&&!row.archivedAt);if(!undoGoal||batch.before.some(allocation=>{const account=(state.accounts||[]).find(row=>row.id===allocation.accountId);return !account||!undoGoal.profileId||!account.profileId||undoGoal.profileId!==account.profileId;}))throw apiError('The previous allocations no longer match this goal’s owner. Reassign the account or edit the allocations before undoing.',409);
        const current=(state.goalAllocations||[]).filter(value=>value.goalId===batch.goalId&&value.active!==false).map(value=>value.id).sort(),expected=[...batch.afterIds].sort();if(JSON.stringify(current)!==JSON.stringify(expected))throw apiError('This goal’s allocations changed after that edit. Review the current allocations before changing them.',409);
        const eligible=new Map(eligibleCashAccounts(state.accounts,state.items,new Date()).filter(account=>account.eligible).map(account=>[account.accountId,account.balance])),other=new Map();for(const allocation of state.goalAllocations||[])if(allocation.active!==false&&allocation.goalId!==batch.goalId)other.set(allocation.accountId,(other.get(allocation.accountId)||0)+allocation.amount);
        for(const allocation of batch.before){if(!eligible.has(allocation.accountId)||allocation.amount>eligible.get(allocation.accountId)-(other.get(allocation.accountId)||0))throw apiError('The previous allocation no longer fits verified cash balances. Refresh the accounts before undoing.',409);}
        const saved=await mutateWithReplay(env,'goal-allocation-undo',input,s=>{checkRevision(s,input);const liveGoal=(s.goals||[]).find(row=>row.id===batch.goalId&&!row.archivedAt);if(!liveGoal||batch.before.some(allocation=>{const account=(s.accounts||[]).find(row=>row.id===allocation.accountId);return !account||!liveGoal.profileId||!account.profileId||liveGoal.profileId!==account.profileId;}))throw apiError('The previous allocations no longer match this goal’s owner.',409);for(const allocation of s.goalAllocations)if(batch.afterIds.includes(allocation.id))allocation.active=false;for(const prior of batch.before){const live=s.goalAllocations.find(value=>value.id===prior.id);if(live){live.active=true;live.profileId=liveGoal.profileId;}else s.goalAllocations.push({...prior,profileId:liveGoal.profileId,active:true});}const entry=s.goalAllocationLedger.find(value=>value.id===batch.id);entry.undoneAt=new Date().toISOString();},(s,revision)=>({ok:true,revision,undone:batch.afterIds.length}),null,'owner');
        return response(saved.result);
      }
      if (path === '/api/link-token' && request.method === 'POST') {
        const input = await body(request);
        const params = { user: { client_user_id: user }, client_name: 'Ledger Personal Finance', language: 'en', country_codes: ['US'], ...(env.PLAID_REDIRECT_URI ? { redirect_uri: env.PLAID_REDIRECT_URI } : {}) };
        if (input.itemId) {
          const item = state.items.find(i => i.id === input.itemId);
          if (!item || item.lifecycle==='unlinked' || !item.token) throw apiError('This connection is unlinked. Add it again to resume access.', 409);
          if (!item.environment || item.environment !== env.PLAID_ENV) throw apiError('Saved connection environment does not match the configured provider environment. No token was sent.');
          if (input.product && input.product !== item.product) throw apiError('Connection type cannot change during update mode.', 409);
          params.access_token = await decryptToken(env, item.token);
        } else {
          const product = input.product || 'transactions';
          if (!['transactions', 'investments'].includes(product)) throw apiError('Choose bank or investment accounts.');
          params.products = [product];
          if (product === 'transactions') params.transactions = { days_requested: 365 };
        }
        const data = await plaid(env, '/link/token/create', params);
        return response({ link_token: data.link_token, environment: env.PLAID_ENV });
      }
      if (path === '/api/exchange-token' && request.method === 'POST') {
        const input = await body(request);
        if(!hasHouseholdAccess(state,user,env))throw apiError('Access denied.',403);
        if (typeof input.public_token !== 'string' || input.public_token.length > 500) throw apiError('Invalid bank authorization.');
        const product = input.product || 'transactions';
        if (!['transactions', 'investments'].includes(product)) throw apiError('Choose bank or investment accounts.');
        if(input.environment&&input.environment!==env.PLAID_ENV)throw apiError('The saved authorization environment does not match the configured provider environment. Restart the connection in its original environment.');
        // Validate encryption before consuming the one-time public token.
        await tokenKey(env);
        const data = await plaid(env, '/item/public_token/exchange', { public_token: input.public_token });
        const token = await encryptToken(env, data.access_token);
        await mutate(env, s => {
          if(!hasHouseholdAccess(s,user,env))throw apiError('Access denied.',403);
          if(!s.owner)s.owner=user;
          const existing=s.items.find(i=>i.id===data.item_id);
          if(existing){existing.name=String(input.name||existing.name||'Connected account').slice(0,100);existing.product=product;existing.environment=env.PLAID_ENV;existing.token=token;existing.lifecycle='connected';existing.error=null;}
          else s.items.push({ id: data.item_id, name: String(input.name || 'Connected account').slice(0,100), product, environment:env.PLAID_ENV, token, cursor: null, lastSync: null, error: null, lifecycle:'connected' });
        });
        return response({ connected: true, ...await startSync(env,'new-connection') });
      }
      if (['/api/sync', '/api/scheduled-sync'].includes(path) && request.method === 'POST') return response(await startSync(env,path==='/api/scheduled-sync'?'scheduled':'manual'));
      if(path==='/api/holding-owner'&&request.method==='POST'){
        const input=await body(request);
        if(input.profileId!==null&&!['peter','maddie','joint'].includes(input.profileId)||typeof input.itemId!=='string'||typeof input.accountId!=='string'||typeof input.securityId!=='string')throw apiError('Choose Peter, Maddie, Joint, or inherit the investment account owner.');
        const exists=(state.holdings||[]).some(row=>row.itemId===input.itemId&&row.accountId===input.accountId&&row.securityId===input.securityId);if(!exists)throw apiError('Investment holding not found. Refresh the holdings list.',404);
        const mutation=await mutateWithReplay(env,'holding-owner',input,s=>{checkRevision(s,input);const holding=(s.holdings||[]).find(row=>row.itemId===input.itemId&&row.accountId===input.accountId&&row.securityId===input.securityId);if(!holding)throw apiError('Investment holding changed during the update. Refresh and try again.',409);const before=holding.profileId??null;if(input.profileId===null)delete holding.profileId;else holding.profileId=input.profileId;holding.profileEditVersion=(Number.isSafeInteger(holding.profileEditVersion)?holding.profileEditVersion:0)+1;holding.profileAttributionHistory=[...(holding.profileAttributionHistory||[]),{before,after:holding.profileId??null,actor:user,at:new Date().toISOString(),revision:(s.revision||0)+1}].slice(-20);},(s,revision)=>({ok:true,revision,profileId:(s.holdings||[]).find(row=>row.itemId===input.itemId&&row.accountId===input.accountId&&row.securityId===input.securityId)?.profileId??null}),null,'holdings');
        return response(mutation.result);
      }
      if(path==='/api/transaction-owner'&&request.method==='POST'){
        const input=await body(request);if(input.profileId!==null&&!['peter','maddie','joint'].includes(input.profileId)||typeof input.id!=='string'||!input.id)throw apiError('Choose Peter, Maddie, Joint, or inherit the account owner.');
        const row=state.transactions.find(transaction=>transaction.id===input.id);if(!row)throw apiError('Transaction not found.',404);const targetOwner=input.profileId??state.accounts.find(account=>account.id===row.accountId)?.profileId??null;const blockers=transactionOwnershipConflicts(state,row,targetOwner);if(blockers.length)throw apiError(blockers.join(' '),409);
        const mutation=await mutateWithReplay(env,'transaction-owner',input,s=>{checkRevision(s,input);const transaction=s.transactions.find(value=>value.id===input.id);if(!transaction)throw apiError('Transaction not found.',404);const liveOwner=input.profileId??s.accounts.find(account=>account.id===transaction.accountId)?.profileId??null,liveBlockers=transactionOwnershipConflicts(s,transaction,liveOwner);if(liveBlockers.length)throw apiError(liveBlockers.join(' '),409);const before=transaction.profileId??null;if(input.profileId===null)delete transaction.profileId;else transaction.profileId=input.profileId;transaction.profileEditVersion=(Number.isSafeInteger(transaction.profileEditVersion)?transaction.profileEditVersion:0)+1;transaction.profileAttributionHistory=[...(transaction.profileAttributionHistory||[]),{before,after:transaction.profileId??null,actor:user,at:new Date().toISOString(),revision:(s.revision||0)+1}].slice(-20);},(s,revision)=>({ok:true,revision,profileId:s.transactions.find(value=>value.id===input.id).profileId??null}),[input.id]);
        return response(mutation.result);
      }
      if (path === '/api/category' && request.method === 'POST') {
        const input = await body(request);
        const category = categoryCatalog(state).find(c => c.id === input.categoryId && !c.archivedAt) || categoryCatalog(state).find(c => c.name === input.category && !c.archivedAt);
        if (!category || !isTransactionCategory(category, state.budgetItemSettings)) throw apiError('Choose a valid transaction category.');
        const transaction=state.transactions.find(row=>row.id===input.id);if(!transaction)throw apiError('Transaction not found.',404);const transactionOwner=transaction.profileId??state.accounts.find(account=>account.id===transaction.accountId)?.profileId??null;if(!category.system&&(category.profileId||'peter')!==transactionOwner)throw apiError('Assign this transaction to the category owner before using that custom category.');
        const saved = await mutateWithReplay(env,'category',input,s => { checkRevision(s,input); const t = s.transactions.find(t => t.id === input.id); if (!t) throw apiError('Transaction not found.', 404); const live = categoryCatalog(s).find(c => c.id === category.id && !c.archivedAt); if (!live) throw apiError('That category is no longer available.', 409); t.override = live.name; t.overrideCategoryId = live.id;delete t.ruleId;delete t.ruleAppliedAt;t.categoryEditVersion=(Number.isSafeInteger(t.categoryEditVersion)?t.categoryEditVersion:0)+1;if (live.name === 'Transfers') refreshReviewFlags(s,{full:true}); else refreshReviewFlags(s,{full:false,onlyIds:new Set([t.id])}); },(s,revision)=>({ok:true,revision}),[input.id]);
        return response(saved.result);
      }
      if(path==='/api/category-bulk'&&request.method==='POST'){
        const input=await body(request),ids=Array.isArray(input.ids)?[...new Set(input.ids)]:[],category=categoryCatalog(state).find(c=>c.id===input.categoryId&&!c.archivedAt);
        if(!ids.length||ids.length>100||ids.some(id=>typeof id!=='string')||!category||!isTransactionCategory(category,state.budgetItemSettings))throw apiError('Choose up to 100 transactions and a valid transaction category.');
        const selectedRows=state.transactions.filter(row=>ids.includes(row.id));if(!category.system&&selectedRows.some(transaction=>(transaction.profileId??state.accounts.find(account=>account.id===transaction.accountId)?.profileId??null)!==(category.profileId||'peter')))throw apiError('Assign selected transactions to the custom category owner before using that category.');
        const id=crypto.randomUUID(),mutation=await mutateWithReplay(env,'category-bulk',input,s=>{checkRevision(s,input);const selected=s.transactions.filter(t=>ids.includes(t.id));if(selected.length!==ids.length)throw apiError('One or more selected transactions are no longer available.',409);s.categoryEditBatches||=[];const changes=selected.map(t=>({id:t.id,override:t.override,overrideCategoryId:t.overrideCategoryId}));for(const [index,t] of selected.entries()){t.override=category.name;t.overrideCategoryId=category.id;delete t.ruleId;delete t.ruleAppliedAt;t.categoryEditVersion=(Number.isSafeInteger(t.categoryEditVersion)?t.categoryEditVersion:0)+1;changes[index].afterVersion=t.categoryEditVersion;}refreshReviewFlags(s,{full:false,onlyIds:new Set(ids)});s.categoryEditBatches.push({id,categoryId:category.id,createdAt:new Date().toISOString(),changes});},(s,revision)=>({ok:true,batchId:id,count:ids.length,revision}),ids);
        return response(mutation.result);
      }
      if(path==='/api/category-bulk-undo'&&request.method==='POST'){
        const input=await body(request),replay=await findOperationReplay(env,state,'category-bulk-undo',input);if(replay.found)return response(replay.response);
        const batch=state.categoryEditBatches?.find(item=>item.id===input.batchId);if(!batch)throw apiError('Bulk edit undo record not found.',404);const scopeConflicts=batchOwnershipConflicts(state,batch.changes.map(change=>change.id),[],input.profileId);if(scopeConflicts.length)throw apiError(scopeConflicts.join(' '),409);
        let undone=0;const saved=await mutateWithReplay(env,'category-bulk-undo',input,s=>{checkRevision(s,input);const index=s.categoryEditBatches.findIndex(item=>item.id===input.batchId);if(index<0)throw apiError('Bulk edit undo record not found.',404);const record=s.categoryEditBatches[index],conflicts=batchOwnershipConflicts(s,record.changes.map(change=>change.id),[],input.profileId);if(conflicts.length)throw apiError(conflicts.join(' '),409);s.categoryEditBatches.splice(index,1);for(const prior of record.changes){const transaction=s.transactions.find(t=>t.id===prior.id);if(!transaction||transaction.overrideCategoryId!==record.categoryId||prior.afterVersion!==undefined&&transaction.categoryEditVersion!==prior.afterVersion)continue;if(prior.override===undefined)delete transaction.override;else transaction.override=prior.override;if(prior.overrideCategoryId===undefined)delete transaction.overrideCategoryId;else transaction.overrideCategoryId=prior.overrideCategoryId;transaction.categoryEditVersion=(Number.isSafeInteger(transaction.categoryEditVersion)?transaction.categoryEditVersion:0)+1;undone++;}},(s,revision)=>({ok:true,revision,undone,skipped:batch.changes.length-undone}),batch.changes.map(change=>change.id));
        return response(saved.result);
      }
      if(path==='/api/category-rules-preview'&&(request.method==='POST'||request.method==='GET')){
        let candidate=null;
        if(request.method==='POST'){const input=await body(request);if(input.rule&&typeof input.rule==='object'){const existing=input.rule.id?(state.categoryRules||[]).find(rule=>rule.id===input.rule.id)||null:null;candidate={...normalizeCategoryRule(state,input.rule,existing),id:existing?.id||input.rule.id||'preview',enabled:input.rule.enabled!==false,createdAt:existing?.createdAt||''};}}
        const changes=previewCategoryRuleChanges(state,candidate);return response({changes:changes.slice(0,500),count:changes.length,revision:Number.isSafeInteger(state.revision)?state.revision:0});
      }
      if(path==='/api/category-rules-apply'&&request.method==='POST'){
        const input=await body(request),replay=await findOperationReplay(env,state,'category-rules-apply',input);if(replay.found)return response(replay.response);let summary=null;
        const mutation=await mutateWithReplay(env,'category-rules-apply',input,s=>{checkRevision(s,input);summary=reconcileTransactionAutomation(s,{seed:seedRules});},(s,revision)=>({ok:true,revision,...(summary||{}),reviewCount:(s.transactions||[]).filter(transaction=>transaction.review===true).length}),null);
        return response(mutation.result);
      }
      if(path==='/api/transactions-review'&&request.method==='POST'){
        const input=await body(request),ids=Array.isArray(input.ids)?[...new Set(input.ids)]:typeof input.id==='string'?[input.id]:[];
        if(!ids.length||ids.length>100||ids.some(id=>typeof id!=='string'))throw apiError('Choose up to 100 transactions to mark reviewed.');
        if(typeof input.reviewed!=='boolean')throw apiError('Choose whether these transactions are reviewed.');
        const replay=await findOperationReplay(env,state,'transactions-review',input);if(replay.found)return response(replay.response);
        const mutation=await mutateWithReplay(env,'transactions-review',input,s=>{checkRevision(s,input);const selected=s.transactions.filter(row=>ids.includes(row.id));if(selected.length!==ids.length)throw apiError('One or more selected transactions are no longer available.',409);markTransactionsReviewed(selected,{reviewed:input.reviewed});refreshReviewFlags(s,{full:false,onlyIds:new Set(ids)});},(s,revision)=>({ok:true,revision,count:ids.length,remaining:(s.transactions||[]).filter(transaction=>transaction.review===true).length}),ids);
        return response(mutation.result);
      }
      if(path==='/api/import-preview'&&request.method==='POST'){
        const input=await body(request);if(input.profileId!==undefined&&input.profileId!==null&&!['peter','maddie','joint'].includes(input.profileId))throw apiError('Choose Peter, Maddie, Joint, or Needs ownership review for the imported account.');const preview=await prepareCsvImport(input,state);
        return response({account:preview.name,accounts:preview.accounts.map(account=>account.name),revision:preview.revision,headers:preview.headers,rows:preview.rows.length,alreadyImported:!!preview.existingBatch,unknownCategories:preview.unknownCategories,overlapCount:preview.overlaps.length,overlaps:preview.overlaps.slice(0,20),sample:preview.rows.slice(0,10).map(({date,merchant,amount,category,categoryId,accountName,unknownCategory})=>({date,merchant,amount,category,categoryId:categoryId||null,accountName,unknownCategory:unknownCategory||null}))});
      }
      if(path==='/api/import'&&request.method==='POST'){
        const input=await body(request);if(input.profileId!==undefined&&input.profileId!==null&&!['peter','maddie','joint'].includes(input.profileId))throw apiError('Choose Peter, Maddie, Joint, or Needs ownership review for the imported account.');const replay=await findOperationReplay(env,state,'import',input);if(replay.found)return response(replay.response);
        const preview=await prepareCsvImport(input,state);
        if(!Number.isSafeInteger(input.revision))throw apiError('Reload the import preview before committing.',409);
        checkRevision(state,input);
        if(preview.existingBatch)return response({imported:0,skipped:preview.rows.length,batchId:preview.fileId,alreadyImported:true,revision:state.revision});
        if(preview.unknownCategories.length)throw apiError('Map unknown categories to an existing bucket or create that bucket before importing.');
        if(preview.overlaps.length&&input.confirmOverlaps!==true)throw apiError('Review matching transactions and explicitly confirm whether to keep these rows.',409);
        let imported=0,skipped=0;
        const plannedIds=preview.rows.map((row,index)=>'csv:'+preview.fileId+':'+index);
        const saved=await mutateWithReplay(env,'import',input,s=>{
          checkRevision(s,input);s.owner=user;s.importBatches||=[];
          if(s.importBatches.some(batch=>batch.id===preview.fileId)){skipped=preview.rows.length;return;}
          for(const account of preview.newAccounts)if(!s.accounts.some(a=>a.id===account.id))s.accounts.push({id:account.id,itemId:null,name:account.name,mask:null,type:'manual',subtype:'CSV import',balance:null,currency:'USD',source:'csv',...(input.profileId?{profileId:input.profileId}:{})});
          const ids=new Set(s.transactions.map(t=>t.id)),transactionIds=[];
          preview.rows.forEach((row,index)=>{const id='csv:'+preview.fileId+':'+index;if(ids.has(id)){skipped++;return;}const {unknownCategory,sourceRow,accountName,...transaction}=row;s.transactions.push({...transaction,...(sourceRow?{sourceRow}:{}),id,accountId:row.accountId,itemId:null,source:'csv',importBatchId:preview.fileId});transactionIds.push(id);imported++;});
          s.importBatches.push({id:preview.fileId,accountId:preview.accountId,accountIds:[...new Set(preview.rows.map(row=>row.accountId))],createdAt:new Date().toISOString(),transactionIds,imported,skipped});
          reconcileTransactionAutomation(s,{seed:seedRules});
        },(s,revision)=>({imported,skipped,batchId:preview.fileId,revision,month:preview.rows.map(t=>t.date.slice(0,7)).sort().at(-1)}),plannedIds);
        return response(saved.result);
      }
      if(path==='/api/transaction-add'&&request.method==='POST'){
        const input=await body(request),replay=await findOperationReplay(env,state,'transaction-add',input);if(replay.found)return response(replay.response);
        const account=state.accounts.find(row=>row.id===input.accountId);
        if(!account||account.archivedAt)throw apiError('Choose one of your accounts.');
        if(!(account.manual===true||account.source==='csv'||account.source==='manual'))throw apiError('Add transactions to accounts you track by hand. Bank-connected accounts fill in automatically.');
        const merchant=typeof input.merchant==='string'?input.merchant.trim():'';
        if(!merchant||merchant.length>100)throw apiError('Enter what the transaction was for (up to 100 characters).');
        if(!validDateOnly(input.date)||input.date<'2000-01-01'||input.date>dateInReportingZone())throw apiError('Choose a date that is not in the future.');
        if(!Number.isSafeInteger(input.amount)||input.amount<1||input.amount>100_000_000_000)throw apiError('Enter an amount greater than zero.');
        if(input.direction!=='spent'&&input.direction!=='received')throw apiError('Choose whether money was spent or received.');
        const wanted=input.direction==='received'&&!input.category?'Income':input.category,catalog=categoryCatalog(state).filter(row=>!row.archivedAt),category=catalog.find(row=>input.categoryId&&row.id===input.categoryId)||catalog.find(row=>row.name===wanted);
        if(!category||!isTransactionCategory(category,state.budgetItemSettings))throw apiError('Choose a valid category.');
        if(!category.system&&(category.profileId||'peter')!==(account.profileId??null))throw apiError('That category belongs to someone else. Choose another category.');
        const id='manual-'+crypto.randomUUID(),transaction={id,itemId:null,accountId:account.id,date:input.date,merchant,amount:input.direction==='received'?-input.amount:input.amount,category:category.name,override:category.name,overrideCategoryId:category.id,categoryEditVersion:1,pending:false,currency:account.currency||'USD',source:'manual'};
        const saved=await mutateWithReplay(env,'transaction-add',input,s=>{checkRevision(s,input);if(!s.accounts.some(row=>row.id===account.id&&!row.archivedAt))throw apiError('Choose one of your accounts.',409);s.transactions.push(transaction);refreshReviewFlags(s,{full:true});s.owner=user;},(s,revision)=>({ok:true,revision,transaction}),[id]);
        return response(saved.result);
      }
      if(path==='/api/transaction-edit'&&request.method==='POST'){
        const input=await body(request),replay=await findOperationReplay(env,state,'transaction-edit',input);if(replay.found)return response(replay.response);
        const transaction=state.transactions.find(row=>row.id===input.id);
        if(!transaction)throw apiError('Transaction not found.',404);
        if(transaction.source!=='manual')throw apiError('Only transactions you added by hand can be edited.');
        const account=state.accounts.find(row=>row.id===input.accountId);
        if(!account||account.archivedAt)throw apiError('Choose one of your accounts.');
        if(!(account.manual===true||account.source==='csv'||account.source==='manual'))throw apiError('Edit transactions in accounts you track by hand. Bank-connected accounts fill in automatically.');
        const merchant=typeof input.merchant==='string'?input.merchant.trim():'';
        if(!merchant||merchant.length>100)throw apiError('Enter what the transaction was for (up to 100 characters).');
        if(!validDateOnly(input.date)||input.date<'2000-01-01'||input.date>dateInReportingZone())throw apiError('Choose a date that is not in the future.');
        if(!Number.isSafeInteger(input.amount)||input.amount<1||input.amount>100_000_000_000)throw apiError('Enter an amount greater than zero.');
        if(input.direction!=='spent'&&input.direction!=='received')throw apiError('Choose whether money was spent or received.');
        const wanted=input.direction==='received'&&!input.category?'Income':input.category,catalog=categoryCatalog(state).filter(row=>!row.archivedAt),category=catalog.find(row=>input.categoryId&&row.id===input.categoryId)||catalog.find(row=>row.name===wanted);
        if(!category||!isTransactionCategory(category,state.budgetItemSettings))throw apiError('Choose a valid category.');
        if(!category.system&&(category.profileId||'peter')!==(account.profileId??null))throw apiError('That category belongs to someone else. Choose another category.');
        const nextAmount=input.direction==='received'?-input.amount:input.amount;
        const linkedNow=row=>(state.transactionSplits||[]).some(split=>split.parentId===row.id||split.transactionId===row.id)||(state.transactionReimbursements||[]).some(link=>link.status!=='unlinked'&&(link.transactionId===row.id||link.reimbursesTransactionId===row.id))||(state.commitmentMatches||[]).some(match=>match.status==='user-confirmed'&&match.transactionId===row.id);
        if(linkedNow(transaction)&&(input.accountId!==transaction.accountId||input.date!==transaction.date||nextAmount!==transaction.amount))throw apiError('This transaction is linked to a split, refund, or bill. Remove that link before changing its account, date, or amount.',409);
        let savedTransaction;
        const saved=await mutateWithReplay(env,'transaction-edit',input,s=>{checkRevision(s,input);const live=s.transactions.find(row=>row.id===input.id);if(!live)throw apiError('Transaction not found.',404);if(live.source!=='manual')throw apiError('Only transactions you added by hand can be edited.',409);const linked=(s.transactionSplits||[]).some(split=>split.parentId===live.id||split.transactionId===live.id)||(s.transactionReimbursements||[]).some(link=>link.status!=='unlinked'&&(link.transactionId===live.id||link.reimbursesTransactionId===live.id))||(s.commitmentMatches||[]).some(match=>match.status==='user-confirmed'&&match.transactionId===live.id);if(linked&&(input.accountId!==live.accountId||input.date!==live.date||nextAmount!==live.amount))throw apiError('This transaction is linked to a split, refund, or bill. Remove that link before changing its account, date, or amount.',409);live.accountId=account.id;live.date=input.date;live.merchant=merchant;live.amount=nextAmount;live.category=category.name;live.override=category.name;live.overrideCategoryId=category.id;live.categoryEditVersion=(Number.isSafeInteger(live.categoryEditVersion)?live.categoryEditVersion:0)+1;live.currency=account.currency||'USD';live.updatedAt=new Date().toISOString();refreshReviewFlags(s,{full:true});s.owner=user;savedTransaction=live;},(s,revision)=>({ok:true,revision,transaction:savedTransaction}),[input.id]);
        return response(saved.result);
      }
      if(path==='/api/transaction-remove'&&request.method==='POST'){
        const input=await body(request),replay=await findOperationReplay(env,state,'transaction-remove',input);if(replay.found)return response(replay.response);
        const transaction=state.transactions.find(row=>row.id===input.id);
        if(!transaction)throw apiError('Transaction not found.',404);
        if(input.confirmed!==true)throw apiError('Confirm that you want to remove this transaction.');
        if(transaction.source!=='manual')throw apiError('Only transactions you added by hand can be removed.');
        const linked=(state.transactionSplits||[]).some(row=>row.parentId===transaction.id||row.transactionId===transaction.id)||(state.transactionReimbursements||[]).some(row=>row.status!=='unlinked'&&(row.transactionId===transaction.id||row.reimbursesTransactionId===transaction.id))||(state.commitmentMatches||[]).some(row=>row.status==='user-confirmed'&&row.transactionId===transaction.id);
        if(linked)throw apiError('This transaction is linked to a split, refund, or bill. Remove that link first.',409);
        const saved=await mutateWithReplay(env,'transaction-remove',input,s=>{checkRevision(s,input);const index=s.transactions.findIndex(row=>row.id===input.id);if(index<0)throw apiError('Transaction not found.',404);s.transactions.splice(index,1);refreshReviewFlags(s,{full:true});s.owner=user;},(s,revision)=>({ok:true,revision,removed:input.id}),[input.id]);
        return response(saved.result);
      }
      if(path==='/api/import-undo'&&request.method==='POST'){
        const input=await body(request),replay=await findOperationReplay(env,state,'import-undo',input);if(replay.found)return response(replay.response);
        const batch=state.importBatches?.find(value=>value.id===input.batchId);
        if(!batch)throw apiError('Import batch not found.',404);const scopeConflicts=batchOwnershipConflicts(state,batch.transactionIds,batch.accountIds||[batch.accountId],input.profileId);if(scopeConflicts.length)throw apiError(scopeConflicts.join(' '),409);
        const saved=await mutateWithReplay(env,'import-undo',input,s=>{checkRevision(s,input);const index=s.importBatches.findIndex(value=>value.id===input.batchId);if(index<0)throw apiError('Import batch not found.',404);const live=s.importBatches[index],conflicts=batchOwnershipConflicts(s,live.transactionIds,live.accountIds||[live.accountId],input.profileId);if(conflicts.length)throw apiError(conflicts.join(' '),409);s.importBatches.splice(index,1);const ids=new Set(batch.transactionIds);s.transactions=s.transactions.filter(t=>!ids.has(t.id));},(s,revision)=>({ok:true,revision,undone:batch.transactionIds.length}),batch.transactionIds);
        return response(saved.result);
      }
      if (path === '/api/manual-account' && request.method === 'POST') {
        const input=await body(request),name=typeof input.name==='string'?input.name.trim():'';
        if(input.action==='archive'||input.action==='restore'||input.action==='include'){
          if(input.action==='include'&&typeof input.value!=='boolean')throw apiError('Choose whether to include this account in reports.');
          const mutation=await mutateWithReplay(env,'manual-account',input,s=>{checkRevision(s,input);const account=s.accounts.find(a=>a.id===input.id&&a.manual);if(!account)throw apiError('Manual account not found.',404);if(input.action==='include')account.includeInReporting=input.value;else account.archivedAt=input.action==='archive'?new Date().toISOString():null;account.updatedAt=new Date().toISOString();},(s,revision)=>({ok:true,revision}),null,'owner');
          return response(mutation.result);
        }
        const allowedTypes=['depository','credit','investment','retirement','hsa','asset','liability','other'];
        const currency=typeof input.currency==='string'?input.currency.toUpperCase():'USD';
        if(!name||name.length>100||typeof input.type!=='string'||!allowedTypes.includes(input.type)||!/^[A-Z]{3}$/.test(currency)||input.profileId!==undefined&&input.profileId!==null&&input.profileId!==''&&!['peter','maddie','joint'].includes(input.profileId)||input.reassignDependencies!==undefined&&typeof input.reassignDependencies!=='boolean'||input.balance!==null&&(!Number.isSafeInteger(input.balance)||Math.abs(input.balance)>1_000_000_000_000)||input.balance!==null&&(!validDateOnly(input.asOf)||input.asOf>dateInReportingZone())||input.institution!==undefined&&(typeof input.institution!=='string'||input.institution.length>100)||input.notes!==undefined&&(typeof input.notes!=='string'||input.notes.length>500)||input.subtype!==undefined&&typeof input.subtype!=='string'||input.includeInReporting!==undefined&&typeof input.includeInReporting!=='boolean')throw apiError('Enter a valid manual account name, type, currency, and observed balance.');
        let savedAccount,ownershipBatchId=null;
        const mutation=await mutateWithReplay(env,'manual-account',input,s=>{
          checkRevision(s,input);
          const existing=input.id?s.accounts.find(a=>a.id===input.id&&a.manual):null;
          if(input.id&&!existing)throw apiError('Manual account not found.',404);
          const now=new Date().toISOString();
          const profileId=input.profileId===undefined?existing?.profileId??null:(input.profileId===null||input.profileId===''?null:normalizeProfileId(input.profileId));
          savedAccount={...(existing||{}),id:existing?.id||crypto.randomUUID(),itemId:null,connectionId:null,source:'manual',manual:true,name,institution:input.institution===undefined?existing?.institution||null:input.institution.trim()||null,type:input.type,subtype:input.subtype===undefined?existing?.subtype||null:input.subtype.trim().slice(0,60)||null,balance:input.balance,currency,balanceAsOf:input.balance===null?null:input.asOf,balanceSource:input.balance===null?null:'manual',profileId,includeInReporting:input.includeInReporting===undefined?existing?.includeInReporting!==false:input.includeInReporting,notes:input.notes===undefined?existing?.notes||'':input.notes.trim(),createdAt:existing?.createdAt||now,updatedAt:now,archivedAt:existing?.archivedAt||null};
          if(existing&&existing.profileId!==profileId){const plan=accountOwnershipPlan(s,existing.id,profileId);if(plan.blockers.length)throw apiError(`Resolve linked records before changing account ownership: ${plan.blockers.join(' ')}`,409);if(plan.dependencies.length&&!input.reassignDependencies)throw apiError(`Confirm reassignment of linked records before changing account ownership: ${plan.dependencies.map(row=>row.name).join(', ')}.`,409);ownershipBatchId=crypto.randomUUID();const dependencyChanges=applyAccountOwnershipDependencies(s,plan,user,now,(s.revision||0)+1,ownershipBatchId);savedAccount.profileEditVersion=(Number.isSafeInteger(existing.profileEditVersion)?existing.profileEditVersion:0)+1;savedAccount.profileAttributionHistory=[...(existing.profileAttributionHistory||[]),{before:existing.profileId??null,after:profileId,actor:user,at:now,revision:(s.revision||0)+1,batchId:ownershipBatchId}].slice(-20);s.accountOwnershipBatches||=[];s.accountOwnershipBatches.push({id:ownershipBatchId,accountId:existing.id,before:existing.profileId??null,after:profileId,afterEditVersion:savedAccount.profileEditVersion,dependencies:dependencyChanges,actor:user,createdAt:now,revision:(s.revision||0)+1,undoneAt:null});}
          if(existing)Object.assign(existing,savedAccount);else s.accounts.push(savedAccount);
          s.owner=user;
        },(s,revision)=>({ok:true,revision,account:savedAccount,ownershipBatchId}),null,'owner');
        return response(mutation.result);
      }
      if (path === '/api/account-update' && request.method === 'POST') {
        const input=await body(request);
        const replay=await findOperationReplay(env,state,'account-update',input);if(replay.found)return response(replay.response);
        if(input.action==='include'&&typeof input.value!=='boolean')throw apiError('Choose whether to include this account in reports.');
        if(input.action==='ownership'&&input.profileId!==null&&!['peter','maddie','joint'].includes(input.profileId))throw apiError('Choose Peter, Maddie, Joint, or Needs ownership review.');
        if(input.reassignDependencies!==undefined&&typeof input.reassignDependencies!=='boolean')throw apiError('Confirm whether linked records should move with this account.');
        let ownershipBatchId=null;
        const saved=await mutateWithReplay(env,'account-update',input,s=>{
          checkRevision(s,input);
          const account=s.accounts.find(a=>a.id===input.id&&!a.manual);
          if(!account)throw apiError('Connected account not found.',404);
          if(input.action==='archive')account.archivedAt=account.archivedAt||new Date().toISOString();
          else if(input.action==='restore')account.archivedAt=null;
          else if(input.action==='include')account.includeInReporting=input.value===true;
          else if(input.action==='ownership'){
            const plan=accountOwnershipPlan(s,account.id,input.profileId);if(plan.blockers.length)throw apiError(`Resolve linked records before changing account ownership: ${plan.blockers.join(' ')}`,409);if(plan.dependencies.length&&!input.reassignDependencies)throw apiError(`Confirm reassignment of linked records before changing account ownership: ${plan.dependencies.map(row=>row.name).join(', ')}.`,409);
            const before=account.profileId??null;if(before!==input.profileId){const now=new Date().toISOString();ownershipBatchId=crypto.randomUUID();const dependencies=applyAccountOwnershipDependencies(s,plan,user,now,(s.revision||0)+1,ownershipBatchId),afterEditVersion=(Number.isSafeInteger(account.profileEditVersion)?account.profileEditVersion:0)+1;account.profileId=input.profileId;account.profileEditVersion=afterEditVersion;account.profileAttributionHistory=[...(account.profileAttributionHistory||[]),{before,after:account.profileId??null,actor:user,at:now,revision:(s.revision||0)+1,batchId:ownershipBatchId}].slice(-20);s.accountOwnershipBatches||=[];s.accountOwnershipBatches.push({id:ownershipBatchId,accountId:account.id,before,after:account.profileId??null,afterEditVersion,dependencies,actor:user,createdAt:now,revision:(s.revision||0)+1,undoneAt:null});}
          }
          else throw apiError('Choose archive, restore, include, or ownership.');
        },(s,revision)=>({ok:true,revision,ownershipBatchId}),null,'owner');
        return response(saved.result);
      }
      if(path==='/api/account-ownership-undo'&&request.method==='POST'){
        const input=await body(request),replay=await findOperationReplay(env,state,'account-ownership-undo',input);if(replay.found)return response(replay.response);
        if(typeof input.batchId!=='string'||!input.batchId)throw apiError('Choose an account ownership change to undo.');
        const initialBatch=(state.accountOwnershipBatches||[]).find(row=>row.id===input.batchId);if(!initialBatch)throw apiError('Account ownership change not found.',404);if(initialBatch.undoneAt)throw apiError('This account ownership change was already undone.',409);
        const initialAccount=state.accounts.find(row=>row.id===initialBatch.accountId);if(!initialAccount)throw apiError('The account no longer exists.',409);
        if((initialAccount.profileId??null)!==initialBatch.after||initialAccount.profileEditVersion!==initialBatch.afterEditVersion)throw apiError('This account changed after the ownership edit. Review its current owner before making another change.',409);
        if(ownershipBatchDependenciesConflict(state,initialBatch))throw apiError('A linked goal, commitment, property, or mortgage changed after this ownership move. Review the current owners before undoing it.',409);const undoPlan=accountOwnershipPlan(state,initialAccount.id,initialBatch.before);if(undoPlan.blockers.length||!ownershipPlanDependenciesCovered(undoPlan,initialBatch))throw apiError(`Resolve linked records before undoing account ownership: ${undoPlan.blockers.join(' ')||'new linked records need review.'}`,409);
        const mutation=await mutateWithReplay(env,'account-ownership-undo',input,s=>{
          checkRevision(s,input);const batch=(s.accountOwnershipBatches||[]).find(row=>row.id===input.batchId),account=s.accounts.find(row=>row.id===batch?.accountId);
          if(!batch||batch.undoneAt||!account||(account.profileId??null)!==batch.after||account.profileEditVersion!==batch.afterEditVersion)throw apiError('This account changed after the ownership edit. Refresh and review its current owner.',409);
          if(ownershipBatchDependenciesConflict(s,batch))throw apiError('A linked record changed after this ownership move. Refresh and review its current owner.',409);const planNow=accountOwnershipPlan(s,account.id,batch.before);if(planNow.blockers.length||!ownershipPlanDependenciesCovered(planNow,batch))throw apiError('Resolve linked records before undoing account ownership.',409);
          const before=account.profileId??null,now=new Date().toISOString();reverseOwnershipDependencies(s,batch,user,now,(s.revision||0)+1);account.profileId=batch.before;account.profileEditVersion=(Number.isSafeInteger(account.profileEditVersion)?account.profileEditVersion:0)+1;account.profileAttributionHistory=[...(account.profileAttributionHistory||[]),{before,after:account.profileId??null,actor:user,at:now,revision:(s.revision||0)+1,undoOf:batch.id}].slice(-20);batch.undoneAt=now;batch.undoneBy=user;s.owner=user;
        },(s,revision)=>({ok:true,undone:true,revision}),null,'owner');return response(mutation.result);
      }
      if (path === '/api/disconnect' && request.method === 'POST') {
        const input = await body(request),item=state.items.find(i=>i.id===input.itemId);checkRevision(state,input);if(!item)throw apiError('Bank connection not found.',404);if(state.syncJob?.status==='running')throw apiError('Wait for the current sync to finish before disconnecting.',409);
        if(item.lifecycle!=='unlinked'&&item.token){if(!item.environment||item.environment!==env.PLAID_ENV)throw apiError('Saved connection environment must be verified before unlinking; no token was sent.');await plaid(env,'/item/remove',{access_token:await decryptToken(env,item.token)});}
        const saved=await mutate(env,s=>{const link=s.items.find(i=>i.id===item.id),sameToken=JSON.stringify(link?.token??null)===JSON.stringify(item.token??null);if(!link||!sameToken||link.lifecycle!==item.lifecycle)throw apiError('This connection changed while unlinking. Refresh and check its status.',409);if(s.syncJob?.status==='running')throw apiError('Wait for the current sync to finish before disconnecting.',409);link.token=null;link.lifecycle='unlinked';link.error=null;link.unlinkedAt=new Date().toISOString();});
        return response({ ok: true, historyRetained:true, revision:saved.revision });
      }
      if (path === '/api/delete-history' && request.method === 'POST') {
        const input=await body(request),item=state.items.find(i=>i.id===input.itemId);checkRevision(state,input);if(!item)throw apiError('Connection history not found.',404);if(state.syncJob?.status==='running')throw apiError('Wait for the current sync to finish before deleting history.',409);if(item.lifecycle!=='unlinked'&&item.token){if(!item.environment||item.environment!==env.PLAID_ENV)throw apiError('Saved connection environment must be verified before deleting history; no token was sent.');await plaid(env,'/item/remove',{access_token:await decryptToken(env,item.token)});}
        const saved=await mutate(env,s=>{const link=s.items.find(i=>i.id===item.id),sameToken=JSON.stringify(link?.token??null)===JSON.stringify(item.token??null);if(!link||!sameToken||link.lifecycle!==item.lifecycle)throw apiError('This connection changed while deleting history. Refresh and check its status.',409);if(s.syncJob?.status==='running')throw apiError('Wait for the current sync to finish before deleting history.',409);s.items=s.items.filter(i=>i.id!==item.id);s.accounts=s.accounts.filter(a=>a.itemId!==item.id);s.transactions=s.transactions.filter(t=>t.itemId!==item.id);s.holdings=(s.holdings||[]).filter(h=>h.itemId!==item.id);});
        return response({ok:true,historyDeleted:true,revision:saved.revision});
      }
      return response({ error: 'Not found' }, 404);
    } catch (e) {
      if(!e.status&&typeof env.logError==='function'){
        const requestId=request.headers.get('x-request-id'),rawRoute=new URL(request.url).pathname,route=/^\/api\/[a-z0-9-]+$/i.test(rawRoute)?rawRoute:'other',errorClass=String(e?.name||'Error').slice(0,64),rawCode=String(e?.code||'');
        env.logError({requestId,method:request.method,route,errorClass,...(/^[A-Z0-9_]{1,64}$/.test(rawCode)?{errorCode:rawCode}:{})});
      }
      return response({ error: e.status ? e.message : 'Something went wrong. Please try again.' }, e.status || 500);
    }
  }
};

function page() {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="description" content="Your spending, beautifully in focus. A private personal finance dashboard."><title>Ledger · Personal finance</title><link rel="stylesheet" href="/assets/styles.css"></head><body><div id="app"></div><div id="toast" role="status" aria-live="polite"></div><script type="module" src="/assets/app.js"></script></body></html>';
}
