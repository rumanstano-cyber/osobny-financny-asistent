import { InputFile, type Bot } from 'grammy';
import { monthlyCommentary, monthlyReportCommentary } from './ai.js';
import { config } from './config.js';
import { supabase } from './supabase.js';
import { AccessRevokedError, assertActiveUserWorkspaceAccess, assertTelegramPrincipalAccess } from './access-control.js';
import { safeErrorLog } from './safe-log.js';
import { renderMonthlyChart } from './report-chart.js';
import { formatLoanSnapshot, workspaceLoanSnapshot, type LoanSnapshot } from './loan-service.js';
import { channelFailure, ReportProviderError, reportOutcome, resendReportError, sendReportParts, telegramReportError, withChannelFailure } from './report-delivery.js';

const reportTimeZone = 'Europe/Bratislava';

export type ReportTransaction = { id: string; transaction_type: 'income' | 'expense' | 'transfer'; amount_minor: number; currency_code: string };
type CategoryAssignmentRow = { transaction_id: string; category: { name: string; slug: string } | { name: string; slug: string }[] | null };
type WorkspaceRow = { id: string; base_currency_code: string };
type MembershipRow = { workspace_id: string; user_id: string; role: string };
type TelegramAccountRow = { user_id: string; external_account_id: string };
type UserEmailRow = { id: string; email: string | null };
type CurrentMonthReportLookup = { report: MonthlyReport; unavailableMessage: null } | { report: null; unavailableMessage: string };
export type ReportPeriod = { start: Date; end: Date; label: string };
type ReportDeliveryType = 'monthly_summary' | 'weekly_summary';
type ReportDelivery = { id: string; dataSnapshot: Record<string, unknown>; attemptCount: number };
type ReportDeliveryClaimRow = { delivery_id: string; data_snapshot: unknown; attempt_count: number };

export type CategorySpend = { name: string; slug: string; amountMinor: number };
export type MonthlyReport = {
  periodStart: Date;
  periodEnd: Date;
  monthLabel: string;
  currencyCode: string;
  incomeMinor: number;
  expenseMinor: number;
  balanceMinor: number;
  categories: CategorySpend[];
  loans?: LoanSnapshot;
};

function formatCurrency(amountMinor: number, currencyCode: string): string {
  return new Intl.NumberFormat('sk-SK', {
    style: 'currency',
    currency: currencyCode,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amountMinor / 100);
}

function zonedDateParts(date: Date): { year: number; month: number; day: number } {
  const values = new Intl.DateTimeFormat('en-CA', {
    timeZone: reportTimeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const value = (type: string) => Number(values.find((part) => part.type === type)?.value);
  return { year: value('year'), month: value('month'), day: value('day') };
}

function zonedDateBoundary(year: number, month: number, day = 1): Date {
  const probe = new Date(Date.UTC(year, month - 1, day, 12));
  const offsetName = new Intl.DateTimeFormat('en-US', {
    timeZone: reportTimeZone,
    timeZoneName: 'longOffset',
  }).formatToParts(probe).find((part) => part.type === 'timeZoneName')?.value ?? 'GMT+00:00';
  const match = offsetName.match(/^GMT([+-])(\d{2}):(\d{2})$/);
  const offsetMinutes = match
    ? (Number(match[2]) * 60 + Number(match[3])) * (match[1] === '+' ? 1 : -1)
    : 0;
  return new Date(Date.UTC(year, month - 1, day) - offsetMinutes * 60_000);
}

function currentMonthPeriod(referenceDate = new Date()): ReportPeriod {
  const { year, month } = zonedDateParts(referenceDate);
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const start = zonedDateBoundary(year, month);
  const end = zonedDateBoundary(nextYear, nextMonth);
  const monthLabel = new Intl.DateTimeFormat('sk-SK', { timeZone: reportTimeZone, month: 'long', year: 'numeric' }).format(start);
  return { start, end, label: monthLabel };
}

/** A local-noon reference date in the last day of the fully completed month. */
export function previousClosedMonthReference(referenceDate = new Date()): Date {
  const { year, month } = zonedDateParts(referenceDate);
  // UTC noon keeps the intended Bratislava calendar date unambiguous around DST.
  return new Date(Date.UTC(year, month - 1, 0, 12));
}

/** Calendar week from Monday 00:00 through the following Monday, in Bratislava time. */
export function weeklyReportPeriod(referenceDate = new Date()): ReportPeriod {
  const { year, month, day } = zonedDateParts(referenceDate);
  const localDate = new Date(Date.UTC(year, month - 1, day));
  const isoWeekday = localDate.getUTCDay() || 7;
  const monday = new Date(localDate);
  monday.setUTCDate(monday.getUTCDate() - isoWeekday + 1);
  const nextMonday = new Date(monday);
  nextMonday.setUTCDate(nextMonday.getUTCDate() + 7);
  return {
    start: zonedDateBoundary(monday.getUTCFullYear(), monday.getUTCMonth() + 1, monday.getUTCDate()),
    end: zonedDateBoundary(nextMonday.getUTCFullYear(), nextMonday.getUTCMonth() + 1, nextMonday.getUTCDate()),
    label: 'tento týždeň',
  };
}

export function summarizeReportTransactions(
  transactions: readonly ReportTransaction[],
  assignmentByTransaction: ReadonlyMap<string, { name: string; slug: string }>,
): Pick<MonthlyReport, 'incomeMinor' | 'expenseMinor' | 'balanceMinor' | 'categories'> {
  const incomeMinor = transactions.filter((item) => item.transaction_type === 'income').reduce((sum, item) => sum + item.amount_minor, 0);
  const expenseTransactions = transactions.filter((item) => item.transaction_type === 'expense');
  const expenseMinor = expenseTransactions.reduce((sum, item) => sum + item.amount_minor, 0);
  const categoryTotals = new Map<string, CategorySpend>();
  for (const transaction of expenseTransactions) {
    const category = assignmentByTransaction.get(transaction.id) ?? { name: 'Ostatné', slug: 'ostatne' };
    const current = categoryTotals.get(category.slug) ?? { ...category, amountMinor: 0 };
    current.amountMinor += transaction.amount_minor;
    categoryTotals.set(category.slug, current);
  }
  return {
    incomeMinor,
    expenseMinor,
    balanceMinor: incomeMinor - expenseMinor,
    categories: [...categoryTotals.values()].sort((left, right) => right.amountMinor - left.amountMinor),
  };
}

function categoryFromAssignment(value: CategoryAssignmentRow['category']): { name: string; slug: string } | null {
  return Array.isArray(value) ? value[0] ?? null : value;
}

async function buildReportForPeriod(workspaceId: string, currencyCode: string, period: ReportPeriod): Promise<MonthlyReport> {
  const { data, error } = await supabase
    .from('financial_transactions')
    .select('id, transaction_type, amount_minor, currency_code')
    .eq('workspace_id', workspaceId)
    .eq('status', 'confirmed')
    .is('deleted_at', null)
    .eq('currency_code', currencyCode)
    .gte('occurred_at', period.start.toISOString())
    .lt('occurred_at', period.end.toISOString());
  if (error) throw new Error(error.message);

  const transactions = (data ?? []) as ReportTransaction[];
  const expenseTransactions = transactions.filter((item) => item.transaction_type === 'expense');

  const transactionIds = expenseTransactions.map((item) => item.id);
  const assignmentByTransaction = new Map<string, { name: string; slug: string }>();
  if (transactionIds.length > 0) {
    const { data: assignments, error: assignmentError } = await supabase
      .from('transaction_category_assignments')
      .select('transaction_id, category:categories!inner(name, slug)')
      .in('transaction_id', transactionIds)
      .is('valid_to', null);
    if (assignmentError) throw new Error(assignmentError.message);
    for (const assignment of (assignments ?? []) as unknown as CategoryAssignmentRow[]) {
      const category = categoryFromAssignment(assignment.category);
      if (category) assignmentByTransaction.set(assignment.transaction_id, category);
    }
  }

  const summary = summarizeReportTransactions(transactions, assignmentByTransaction);

  const loans = await workspaceLoanSnapshot(workspaceId);
  return {
    periodStart: period.start,
    periodEnd: period.end,
    monthLabel: period.label,
    currencyCode,
    ...summary,
    ...(loans.entries.length ? { loans } : {}),
  };
}

export async function buildMonthlyReport(workspaceId: string, currencyCode: string, referenceDate = new Date()): Promise<MonthlyReport> {
  return buildReportForPeriod(workspaceId, currencyCode, currentMonthPeriod(referenceDate));
}

async function buildCurrentWeekReport(workspaceId: string, currencyCode: string, referenceDate = new Date()): Promise<MonthlyReport> {
  return buildReportForPeriod(workspaceId, currencyCode, weeklyReportPeriod(referenceDate));
}

function reportNumbers(report: MonthlyReport, previousExpenseMinor?: number): string {
  const categories = report.categories.slice(0, 5).map((item) => `${item.name}: ${formatCurrency(item.amountMinor, report.currencyCode)}`).join(', ') || 'žiadne výdavky';
  const trend = previousExpenseMinor === undefined
    ? ''
    : ` Výdavky v predchádzajúcom mesiaci: ${formatCurrency(previousExpenseMinor, report.currencyCode)}.`;
  return `Mesiac: ${report.monthLabel}. Príjmy: ${formatCurrency(report.incomeMinor, report.currencyCode)}. Výdavky: ${formatCurrency(report.expenseMinor, report.currencyCode)}. Bilancia: ${formatCurrency(report.balanceMinor, report.currencyCode)}.${trend} Top kategórie: ${categories}.`;
}

export function telegramCaption(report: MonthlyReport, commentary: string): string {
  const categoryLines = report.categories.slice(0, 8).map((item) => {
    const share = report.expenseMinor > 0 ? Math.round((item.amountMinor / report.expenseMinor) * 100) : 0;
    return `• ${htmlEscape(item.name)}: ${htmlEscape(formatCurrency(item.amountMinor, report.currencyCode))} (${share} %)`;
  });
  const income = formatCurrency(report.incomeMinor, report.currencyCode);
  const expense = formatCurrency(report.expenseMinor, report.currencyCode);
  const balance = formatCurrency(Math.abs(report.balanceMinor), report.currencyCode);
  const balancePrefix = report.balanceMinor > 0 ? '+' : report.balanceMinor < 0 ? '-' : '';
  return [
    `📊 <b>Mesačný prehľad – ${htmlEscape(report.monthLabel)}</b>`,
    `🟢 <b>Príjmy: +${htmlEscape(income)}</b>`,
    `🔴 <b>Výdavky: -${htmlEscape(expense)}</b>`,
    `⚪ <b>Bilancia: ${balancePrefix}${htmlEscape(balance)}</b>`,
    '',
    '<b>Výdavky podľa kategórií:</b>',
    ...(categoryLines.length > 0 ? categoryLines : ['• Zatiaľ žiadne výdavky']),
    '',
    htmlEscape(commentary),
    ...(report.loans?.entries.length ? ['', htmlEscape(formatLoanSnapshot(report.loans))] : []),
  ].join('\n');
}

export function telegramReportParts(report: MonthlyReport, commentary: string): { caption: string | undefined; messages: string[] } {
  const base = telegramCaption({ ...report, loans: undefined }, commentary);
  const loanText = report.loans?.entries.length ? htmlEscape(formatLoanSnapshot(report.loans)) : '';
  const messages = splitTelegramReportText(loanText);
  if (base.length > 1000) {
    messages.unshift(...splitTelegramReportText(base));
    return { caption: undefined, messages };
  }
  return { caption: base, messages };
}

export function splitTelegramReportText(value: string): string[] {
  if (!value) return [];
  const lines = value.split('\n');
  const messages: string[] = [];
  let current = '';
  for (const line of lines) {
    if (current && current.length + line.length + 1 > 4000) {
      messages.push(current);
      current = '';
    }
    current = current ? `${current}\n${line}` : line;
  }
  if (current) messages.push(current);
  return messages;
}

function htmlEscape(value: string): string {
  return value.replace(/[&<>'"]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[character] ?? character);
}

export function reportEmailHtml(report: MonthlyReport, commentary: string): string {
  const categoryRows = report.categories.map((item) => `<tr><td>${htmlEscape(item.name)}</td><td style="text-align:right">${htmlEscape(formatCurrency(item.amountMinor, report.currencyCode))}</td></tr>`).join('');
  const loanSection = report.loans?.entries.length ? `<h2>Pôžičky</h2><p>${htmlEscape(formatLoanSnapshot(report.loans)).replaceAll('\n', '<br>')}</p>` : '';
  return `<!doctype html><html><body style="font-family:Arial,sans-serif;color:#111827"><h1>Mesačný prehľad – ${htmlEscape(report.monthLabel)}</h1><img src="cid:ofa-monthly-chart" alt="Graf výdavkov" style="max-width:100%;height:auto"><table style="border-collapse:collapse;margin:16px 0"><tr><td>Príjmy</td><td>${htmlEscape(formatCurrency(report.incomeMinor, report.currencyCode))}</td></tr><tr><td>Výdavky</td><td>${htmlEscape(formatCurrency(report.expenseMinor, report.currencyCode))}</td></tr><tr><td><strong>Bilancia</strong></td><td><strong>${htmlEscape(formatCurrency(report.balanceMinor, report.currencyCode))}</strong></td></tr></table><p>${htmlEscape(commentary)}</p><h2>Výdavky podľa kategórií</h2><table style="border-collapse:collapse">${categoryRows || '<tr><td>Bez výdavkov</td><td></td></tr>'}</table>${loanSection}</body></html>`;
}

export function reportEmailPayload(report: MonthlyReport, commentary: string, chartImage: Buffer, recipient: string, sender: string) {
  return {
    from: sender,
    to: [recipient],
    subject: `Mesačný finančný prehľad – ${report.monthLabel}`,
    html: reportEmailHtml(report, commentary),
    attachments: [{ filename: 'mesacny-graf.png', content: chartImage.toString('base64'), content_type: 'image/png', content_id: 'ofa-monthly-chart' }],
  };
}

function isEmailDeliveryConfigured(): boolean {
  const missing = [
    !config.RESEND_API_KEY ? 'RESEND_API_KEY' : null,
    !config.EMAIL_FROM ? 'EMAIL_FROM' : null,
  ].filter((value): value is string => value !== null);
  if (missing.length > 0) {
    console.warn('Monthly e-mail delivery skipped: missing configuration', { missing });
    return false;
  }
  return true;
}

async function sendReportEmail(report: MonthlyReport, commentary: string, chartImage: Buffer, recipient: string, idempotencyKey: string): Promise<void> {
  if (!config.RESEND_API_KEY || !config.EMAIL_FROM) throw new ReportProviderError('resend_not_configured', false);
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${config.RESEND_API_KEY}`, 'content-type': 'application/json', 'idempotency-key': idempotencyKey },
    body: JSON.stringify(reportEmailPayload(report, commentary, chartImage, recipient, config.EMAIL_FROM)),
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw await resendReportError(response);
}

function deliverySnapshot(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function deliveredChannels(snapshot: Record<string, unknown>): Record<string, true> {
  const channels = snapshot.delivery_channels;
  if (channels === null || typeof channels !== 'object' || Array.isArray(channels)) return {};
  return Object.fromEntries(Object.entries(channels).filter(([, delivered]) => delivered === true)) as Record<string, true>;
}

export function isReportChannelDelivered(snapshot: unknown, channel: string): boolean {
  return deliveredChannels(deliverySnapshot(snapshot))[channel] === true;
}

async function claimReportDelivery(workspace: WorkspaceRow, report: MonthlyReport, reportType: ReportDeliveryType): Promise<ReportDelivery | null> {
  const snapshot = {
    incomeMinor: report.incomeMinor,
    expenseMinor: report.expenseMinor,
    balanceMinor: report.balanceMinor,
    categories: report.categories,
    delivery_channels: {},
  };
  const { data, error } = await supabase.rpc('claim_scheduled_report_delivery', {
    p_workspace_id: workspace.id,
    p_report_type: reportType,
    p_period_start: report.periodStart.toISOString(),
    p_period_end: report.periodEnd.toISOString(),
    p_base_currency_code: workspace.base_currency_code,
    p_data_snapshot: snapshot,
    p_lease_interval: '15 minutes',
  });
  if (error) throw new Error(error.message);
  const claimed = ((data as ReportDeliveryClaimRow[] | null) ?? [])[0];
  if (!claimed) return null;
  return {
    id: claimed.delivery_id,
    dataSnapshot: deliverySnapshot(claimed.data_snapshot),
    attemptCount: claimed.attempt_count,
  };
}

async function markChannelDelivered(delivery: ReportDelivery, channel: string): Promise<ReportDelivery> {
  const nextSnapshot = {
    ...delivery.dataSnapshot,
    delivery_channels: { ...deliveredChannels(delivery.dataSnapshot), [channel]: true },
  };
  return saveDeliverySnapshot(delivery, nextSnapshot);
}

async function saveDeliverySnapshot(delivery: ReportDelivery, nextSnapshot: Record<string, unknown>): Promise<ReportDelivery> {
  const { data, error } = await supabase
    .from('report_deliveries')
    .update({ data_snapshot: nextSnapshot })
    .eq('id', delivery.id)
    .eq('status', 'generated')
    .eq('attempt_count', delivery.attemptCount)
    .select('id, data_snapshot')
    .maybeSingle();
  if (error || !data) throw new Error(error?.message ?? 'Unable to persist report delivery channel state');
  return { ...delivery, id: data.id as string, dataSnapshot: deliverySnapshot(data.data_snapshot) };
}

function canSendChannel(delivery: ReportDelivery, channel: string): boolean {
  if (isReportChannelDelivered(delivery.dataSnapshot, channel)) return false;
  const failure = channelFailure(delivery.dataSnapshot, channel);
  return !failure || (failure.retryAt !== undefined && failure.retryAt <= Date.now());
}

async function markChannelFailure(delivery: ReportDelivery, channel: string, error: unknown): Promise<ReportDelivery> {
  const failure = error instanceof ReportProviderError
    ? error : new ReportProviderError(channel.startsWith('telegram:') ? 'telegram_transport_or_processing' : 'resend_transport_or_processing', true);
  console.warn('Scheduled report channel failed', {
    deliveryId: delivery.id, code: failure.code, retryable: failure.retryable, attempt: delivery.attemptCount,
  });
  return saveDeliverySnapshot(delivery, withChannelFailure(delivery.dataSnapshot, channel, failure));
}

async function completeReportChannels(delivery: ReportDelivery, activeChannels: string[]) {
  const outcome = reportOutcome(delivery.dataSnapshot, activeChannels);
  if (outcome.status === 'failed') {
    // Keep the actual attempt count. The claim RPC skips failed rows whose next attempt is in the future.
    const { data, error } = await supabase.from('report_deliveries').update({
      status: 'failed', claimed_at: null, last_error: outcome.error, next_attempt_at: 'infinity',
    }).eq('id', delivery.id).eq('status', 'generated').eq('attempt_count', delivery.attemptCount).select('id').maybeSingle();
    if (error || !data) throw new Error(error?.message ?? 'Unable to persist terminal report failure');
  } else {
    await completeReportDelivery(delivery.id, outcome.status === 'sent',
      outcome.error ?? (outcome.status === 'cancelled' ? 'No active report recipient' : null), outcome.status === 'cancelled');
  }
  return outcome.status;
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export async function sendTelegramWithRetry<T>(
  send: () => Promise<T>,
  options: { attempts?: number; retryDelayMs?: number; sleep?: (milliseconds: number) => Promise<void> } = {},
): Promise<T> {
  const attempts = Math.max(1, options.attempts ?? 3);
  const retryDelayMs = options.retryDelayMs ?? 750;
  const sleep = options.sleep ?? wait;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await send();
    } catch (error) {
      const failure = telegramReportError(error);
      lastError = failure ?? error;
      if (failure && (!failure.retryable || failure.retryAfterMs > 5000)) throw failure;
      if (attempt < attempts) await sleep(Math.max(retryDelayMs * attempt, failure?.retryAfterMs ?? 0));
    }
  }
  throw lastError;
}

async function completeReportDelivery(
  deliveryId: string,
  succeeded: boolean,
  errorMessage: string | null,
  cancelled = false,
): Promise<void> {
  const { data, error } = await supabase.rpc('complete_scheduled_report_delivery', {
    p_delivery_id: deliveryId,
    p_succeeded: succeeded,
    p_error: errorMessage,
    p_cancelled: cancelled,
  });
  if (error || data !== true) throw new Error(error?.message ?? 'Unable to complete report delivery');
}

async function cancelInaccessibleReportDeliveries(reportType: ReportDeliveryType): Promise<void> {
  const { error } = await supabase.rpc('cancel_inaccessible_scheduled_report_deliveries', {
    p_report_type: reportType,
  });
  if (error) throw new Error(error.message);
}

/**
 * Send a monthly report for every active workspace, or for exactly one
 * workspace when `workspaceId` is provided. The scoped mode is used only by
 * the protected operational endpoint, so a manual delivery cannot reach
 * unrelated customers.
 */
export async function sendMonthlyReports(
  bot: Bot,
  referenceDate = new Date(),
  workspaceId?: string,
): Promise<{ delivered: number; skipped: number; failed: number }> {
  await cancelInaccessibleReportDeliveries('monthly_summary');

  const { data: accounts, error: accountError } = await supabase
    .from('channel_accounts')
    .select('user_id, external_account_id')
    .eq('channel', 'telegram')
    .is('unlinked_at', null);
  if (accountError) throw new Error(accountError.message);

  const telegramAccounts = (accounts ?? []) as TelegramAccountRow[];
  const telegramAccountByUser = new Map(telegramAccounts.map((account) => [account.user_id, account]));

  let membershipQuery = supabase
    .from('workspace_members')
    .select('workspace_id, user_id, role')
    .eq('status', 'active')
    .is('removed_at', null);
  if (workspaceId) membershipQuery = membershipQuery.eq('workspace_id', workspaceId);
  const { data: memberships, error: membershipError } = await membershipQuery;
  if (membershipError) throw new Error(membershipError.message);
  const candidateMemberships = (memberships ?? []) as MembershipRow[];
  if (candidateMemberships.length === 0) return { delivered: 0, skipped: 0, failed: 0 };
  const emailDeliveryEnabled = isEmailDeliveryConfigured();

  const userIds = [...new Set(candidateMemberships.map((membership) => membership.user_id))];
  const { data: users, error: userError } = await supabase
    .from('ofa_users')
    .select('id, email')
    .in('id', userIds)
    .eq('status', 'active')
    .is('deleted_at', null);
  if (userError) throw new Error(userError.message);
  const activeUserIds = new Set(((users ?? []) as UserEmailRow[]).map((user) => user.id));
  const activeMemberships = candidateMemberships.filter((membership) => activeUserIds.has(membership.user_id));
  if (activeMemberships.length === 0) return { delivered: 0, skipped: 0, failed: 0 };
  const emailByUserId = new Map(
    ((users ?? []) as UserEmailRow[])
      .filter((user): user is UserEmailRow & { email: string } => Boolean(user.email?.trim()))
      .map((user) => [user.id, user.email.trim()]),
  );

  const workspaceIds = [...new Set(activeMemberships.map((membership) => membership.workspace_id))];
  const { data: workspaces, error: workspaceError } = await supabase.from('workspaces').select('id, base_currency_code').in('id', workspaceIds).is('deleted_at', null);
  if (workspaceError) throw new Error(workspaceError.message);
  const workspaceById = new Map(((workspaces ?? []) as WorkspaceRow[]).map((workspace) => [workspace.id, workspace]));

  const membershipsByWorkspace = new Map<string, MembershipRow[]>();
  for (const membership of activeMemberships) {
    const current = membershipsByWorkspace.get(membership.workspace_id) ?? [];
    current.push(membership);
    membershipsByWorkspace.set(membership.workspace_id, current);
  }

  let delivered = 0;
  let skipped = 0;
  let failed = 0;
  for (const [workspaceId, workspaceMemberships] of membershipsByWorkspace) {
    const workspace = workspaceById.get(workspaceId);
    if (!workspace) continue;
    try {
      const report = await buildMonthlyReport(workspace.id, workspace.base_currency_code, referenceDate);
      let delivery = await claimReportDelivery(workspace, report, 'monthly_summary');
      if (!delivery) {
        skipped += 1;
        continue;
      }
      const savedCommentary = delivery.dataSnapshot.monthly_commentary;
      let commentary: string;
      if (typeof savedCommentary === 'string') {
        commentary = savedCommentary;
      } else {
        const previousReferenceDate = new Date(report.periodStart.getTime() - 12 * 60 * 60 * 1_000);
        const previousReport = await buildMonthlyReport(workspace.id, workspace.base_currency_code, previousReferenceDate);
        const numbers = reportNumbers(report, previousReport.expenseMinor);
        let generatedCommentary: string;
        try { generatedCommentary = await monthlyReportCommentary(numbers, `workspace:${workspace.id}`); } catch {
          generatedCommentary = 'Prehľad je pripravený. Odporúča sa sledovať najväčšie kategórie výdavkov v ďalšom mesiaci.';
        }
        delivery = await saveDeliverySnapshot(delivery, { ...delivery.dataSnapshot, monthly_commentary: generatedCommentary });
        commentary = generatedCommentary;
      }
      const chartImage = await renderMonthlyChart(report);
      // A successful channel is persisted independently. On a later retry it
      // must remain successful even when there is nothing left to send.
      const revokedUserIds = new Set<string>();
      for (const membership of workspaceMemberships) {
        const account = telegramAccountByUser.get(membership.user_id);
        const telegramChannel = `telegram:${membership.user_id}`;
        if (account && canSendChannel(delivery, telegramChannel)) {
          try {
            await assertActiveUserWorkspaceAccess(membership.user_id, workspace.id);
            const principal = await assertTelegramPrincipalAccess(account.external_account_id, { workspaceId: workspace.id });
            if (principal.userId !== membership.user_id) throw new AccessRevokedError();
            const parts = telegramReportParts(report, commentary);
            await sendReportParts(delivery.dataSnapshot, telegramChannel, [
              { key: `photo:${parts.caption ?? ''}`, send: () => sendTelegramWithRetry(() => bot.api.sendPhoto(account.external_account_id, new InputFile(chartImage, 'mesacny-graf.png'), { caption: parts.caption, parse_mode: 'HTML' })) },
              ...parts.messages.map((message) => ({
                key: message,
                send: () => sendTelegramWithRetry(() => bot.api.sendMessage(account.external_account_id, message, { parse_mode: 'HTML' })),
              })),
            ], async (snapshot) => { delivery = await saveDeliverySnapshot(delivery!, snapshot); });
            delivery = await markChannelDelivered(delivery, telegramChannel);
          } catch (error) {
            if (error instanceof AccessRevokedError) {
              revokedUserIds.add(membership.user_id);
              console.info('Telegram monthly report skipped after access revocation', { workspaceId: workspace.id, userId: membership.user_id });
            } else {
              delivery = await markChannelFailure(delivery, telegramChannel, error);
            }
          }
        }

        const email = emailByUserId.get(membership.user_id);
        const emailChannel = `email:${membership.user_id}`;
        if (email && emailDeliveryEnabled && canSendChannel(delivery, emailChannel)) {
          try {
            await assertActiveUserWorkspaceAccess(membership.user_id, workspace.id);
            await sendReportEmail(report, commentary, chartImage, email, `monthly-report/${delivery.id}/${membership.user_id}`);
            delivery = await markChannelDelivered(delivery, emailChannel);
          } catch (error) {
            if (error instanceof AccessRevokedError) {
              revokedUserIds.add(membership.user_id);
              console.info('Monthly e-mail report skipped after access revocation', { workspaceId: workspace.id, userId: membership.user_id });
            } else {
              delivery = await markChannelFailure(delivery, emailChannel, error);
            }
          }
        }
      }
      const activeRecipients = workspaceMemberships.filter((membership) => !revokedUserIds.has(membership.user_id));
      const activeChannels = activeRecipients.flatMap(({ user_id }) => [
        ...(telegramAccountByUser.has(user_id) ? [`telegram:${user_id}`] : []),
        ...(emailDeliveryEnabled && emailByUserId.has(user_id) ? [`email:${user_id}`] : []),
      ]);
      const outcome = await completeReportChannels(delivery, activeChannels);
      if (outcome === 'sent') delivered += 1;
      else if (outcome === 'cancelled') skipped += 1;
      else failed += 1;
    } catch (error) {
      failed += 1;
      console.error('Monthly report generation failed', { workspaceId, error: safeErrorLog(error) });
    }
  }
  return { delivered, skipped, failed };
}

export function weeklyTelegramCaption(report: MonthlyReport): string {
  const topCategories = report.categories.slice(0, 3).map((item) => {
    const share = report.expenseMinor > 0 ? Math.round((item.amountMinor / report.expenseMinor) * 100) : 0;
    return `• ${htmlEscape(item.name)}: ${htmlEscape(formatCurrency(item.amountMinor, report.currencyCode))} (${share} %)`;
  });
  const balance = formatCurrency(Math.abs(report.balanceMinor), report.currencyCode);
  const balancePrefix = report.balanceMinor > 0 ? '+' : report.balanceMinor < 0 ? '-' : '';
  const topCategory = report.categories[0];
  const insight = topCategory
    ? `Najviac výdavkov bolo na <b>${htmlEscape(topCategory.name)}</b>.`
    : 'Za tento týždeň zatiaľ nie sú evidované žiadne výdavky.';
  return [
    '📅 <b>Týždenný prehľad</b>',
    `🟢 <b>Príjmy: +${htmlEscape(formatCurrency(report.incomeMinor, report.currencyCode))}</b>`,
    `🔴 <b>Výdavky: -${htmlEscape(formatCurrency(report.expenseMinor, report.currencyCode))}</b>`,
    `⚪ <b>Bilancia: ${balancePrefix}${htmlEscape(balance)}</b>`,
    '',
    '<b>Top kategórie:</b>',
    ...(topCategories.length > 0 ? topCategories : ['• Zatiaľ žiadne výdavky']),
    '',
    insight,
    ...(report.loans?.entries.length ? ['', htmlEscape(formatLoanSnapshot(report.loans))] : []),
  ].join('\n');
}

/** Delivers one short closed-week report to every active Telegram member. */
export async function sendWeeklyReports(bot: Bot, referenceDate = new Date()): Promise<{ delivered: number; skipped: number; failed: number }> {
  await cancelInaccessibleReportDeliveries('weekly_summary');

  const { data: accounts, error: accountError } = await supabase
    .from('channel_accounts')
    .select('user_id, external_account_id')
    .eq('channel', 'telegram')
    .is('unlinked_at', null);
  if (accountError) throw new Error(accountError.message);
  const telegramAccountByUser = new Map(((accounts ?? []) as TelegramAccountRow[]).map((account) => [account.user_id, account]));

  const { data: memberships, error: membershipError } = await supabase
    .from('workspace_members')
    .select('workspace_id, user_id, role')
    .eq('status', 'active')
    .is('removed_at', null);
  if (membershipError) throw new Error(membershipError.message);
  const candidateMemberships = (memberships ?? []) as MembershipRow[];
  const candidateUserIds = [...new Set(candidateMemberships.map((membership) => membership.user_id))];
  if (candidateUserIds.length === 0) return { delivered: 0, skipped: 0, failed: 0 };
  const { data: users, error: userError } = await supabase
    .from('ofa_users')
    .select('id')
    .in('id', candidateUserIds)
    .eq('status', 'active')
    .is('deleted_at', null);
  if (userError) throw new Error(userError.message);
  const activeUserIds = new Set((users ?? []).map((user) => user.id));
  const membershipsByWorkspace = new Map<string, MembershipRow[]>();
  for (const membership of candidateMemberships) {
    if (!activeUserIds.has(membership.user_id)) continue;
    const current = membershipsByWorkspace.get(membership.workspace_id) ?? [];
    current.push(membership);
    membershipsByWorkspace.set(membership.workspace_id, current);
  }
  if (membershipsByWorkspace.size === 0) return { delivered: 0, skipped: 0, failed: 0 };

  const { data: workspaces, error: workspaceError } = await supabase
    .from('workspaces')
    .select('id, base_currency_code')
    .in('id', [...membershipsByWorkspace.keys()])
    .is('deleted_at', null);
  if (workspaceError) throw new Error(workspaceError.message);
  const workspaceById = new Map(((workspaces ?? []) as WorkspaceRow[]).map((workspace) => [workspace.id, workspace]));

  let delivered = 0;
  let skipped = 0;
  let failed = 0;
  for (const [workspaceId, workspaceMemberships] of membershipsByWorkspace) {
    const workspace = workspaceById.get(workspaceId);
    if (!workspace) continue;
    try {
      const report = await buildCurrentWeekReport(workspace.id, workspace.base_currency_code, referenceDate);
      let delivery = await claimReportDelivery(workspace, report, 'weekly_summary');
      if (!delivery) {
        skipped += 1;
        continue;
      }
      const revokedUserIds = new Set<string>();
      for (const membership of workspaceMemberships) {
        const account = telegramAccountByUser.get(membership.user_id);
        if (!account) continue;
        const telegramChannel = `telegram:${membership.user_id}`;
        if (!canSendChannel(delivery, telegramChannel)) continue;
        try {
          await assertActiveUserWorkspaceAccess(membership.user_id, workspace.id);
          const principal = await assertTelegramPrincipalAccess(account.external_account_id, { workspaceId: workspace.id });
          if (principal.userId !== membership.user_id) throw new AccessRevokedError();
          const parts = splitTelegramReportText(weeklyTelegramCaption(report)).map((message) => ({
            key: message,
            send: () => sendTelegramWithRetry(() => bot.api.sendMessage(account.external_account_id, message, { parse_mode: 'HTML' })),
          }));
          await sendReportParts(delivery.dataSnapshot, telegramChannel, parts, async (snapshot) => {
            delivery = await saveDeliverySnapshot(delivery!, snapshot);
          });
          delivery = await markChannelDelivered(delivery, telegramChannel);
        } catch (error) {
          if (error instanceof AccessRevokedError) {
            revokedUserIds.add(membership.user_id);
            console.info('Telegram weekly report skipped after access revocation', { workspaceId: workspace.id, userId: membership.user_id });
          } else {
            delivery = await markChannelFailure(delivery, telegramChannel, error);
          }
        }
      }
      const activeRecipients = workspaceMemberships.filter((membership) => !revokedUserIds.has(membership.user_id));
      const activeChannels = activeRecipients.filter(({ user_id }) => telegramAccountByUser.has(user_id))
        .map(({ user_id }) => `telegram:${user_id}`);
      const outcome = await completeReportChannels(delivery, activeChannels);
      if (outcome === 'sent') delivered += 1;
      else if (outcome === 'cancelled') skipped += 1;
      else failed += 1;
    } catch (error) {
      failed += 1;
      console.error('Weekly report generation failed', { workspaceId, error: safeErrorLog(error) });
    }
  }
  return { delivered, skipped, failed };
}

async function loadCurrentMonthReport(telegramUserId: string): Promise<CurrentMonthReportLookup> {
  const { data: account } = await supabase.from('channel_accounts').select('user_id').eq('channel', 'telegram').eq('external_account_id', telegramUserId).is('unlinked_at', null).single();
  if (!account) return { report: null, unavailableMessage: 'Zatiaľ nie sú k dispozícii žiadne uložené transakcie.' };
  const { data: user } = await supabase.from('ofa_users').select('id').eq('id', account.user_id).eq('status', 'active').is('deleted_at', null).maybeSingle();
  if (!user) return { report: null, unavailableMessage: 'Prístup k účtu nie je aktívny.' };
  const { data: membership } = await supabase.from('workspace_members').select('workspace_id').eq('user_id', account.user_id).eq('status', 'active').is('removed_at', null).limit(1).single();
  if (!membership) return { report: null, unavailableMessage: 'Finančný priestor sa nepodarilo nájsť.' };
  const { data: workspace } = await supabase.from('workspaces').select('base_currency_code').eq('id', membership.workspace_id).is('deleted_at', null).single();
  if (!workspace) return { report: null, unavailableMessage: 'Finančný priestor sa nepodarilo nájsť.' };
  const report = await buildMonthlyReport(membership.workspace_id, workspace.base_currency_code);
  return { report, unavailableMessage: null };
}

export async function currentMonthSummary(telegramUserId: string): Promise<string> {
  const lookup = await loadCurrentMonthReport(telegramUserId);
  if (!lookup.report) return lookup.unavailableMessage;
  const report = lookup.report;
  const summary = reportNumbers(report);
  try { return `${summary}\n${await monthlyCommentary(summary, `telegram:${telegramUserId}`)}`; } catch { return summary; }
}

export type CurrentMonthVisualReport = { chartImage: Buffer | null; caption: string; messages: string[] };

export async function currentMonthVisualReport(telegramUserId: string): Promise<CurrentMonthVisualReport> {
  const lookup = await loadCurrentMonthReport(telegramUserId);
  if (!lookup.report) return { chartImage: null, caption: lookup.unavailableMessage, messages: [] };

  const summary = reportNumbers(lookup.report);
  let commentary = '';
  try { commentary = await monthlyCommentary(summary, `telegram:${telegramUserId}`); } catch { commentary = 'Prehľad je pripravený. Odporúča sa sledovať najväčšie kategórie výdavkov.'; }
  const parts = telegramReportParts(lookup.report, commentary);
  return {
    chartImage: lookup.report.categories.length > 0 ? await renderMonthlyChart(lookup.report) : null,
    caption: parts.caption ?? '',
    messages: parts.messages,
  };
}
