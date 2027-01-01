import { createHash } from 'node:crypto';
import { GrammyError } from 'grammy';

type Snapshot = Record<string, unknown>;

export class ReportProviderError extends Error {
  constructor(
    public readonly code: string,
    public readonly retryable: boolean,
    public readonly retryAfterMs = 0,
  ) {
    super(code);
  }
}

export function telegramReportError(error: unknown): ReportProviderError | null {
  if (!(error instanceof GrammyError)) return null;
  const status = error.error_code;
  if (status === 403 && /bot was blocked by the user/i.test(error.description)) {
    return new ReportProviderError('telegram_bot_blocked', false);
  }
  if (status === 403 && /user is deactivated/i.test(error.description)) {
    return new ReportProviderError('telegram_user_deactivated', false);
  }
  if (status === 400 && /chat not found/i.test(error.description)) {
    return new ReportProviderError('telegram_chat_not_found', false);
  }
  return new ReportProviderError(
    `telegram_http_${status}`, status === 408 || status === 429 || status >= 500,
    status === 429 ? (error.parameters.retry_after ?? 0) * 1000 : 0,
  );
}

export async function resendReportError(response: Response): Promise<ReportProviderError> {
  const body: { name?: unknown; message?: unknown } | null = await response.json().catch(() => null);
  const status = response.status;
  const code = body?.name;
  if (status === 403 && typeof body?.message === 'string') {
    if (/only send testing emails/i.test(body.message)) return new ReportProviderError('resend_test_recipients_only', false);
    if (/domain.{0,160}not verified/i.test(body.message)) return new ReportProviderError('resend_sender_domain_unverified', false);
  }
  const knownCode = typeof code === 'string' && [
    'invalid_to_address', 'invalid_from_address', 'validation_error', 'concurrent_idempotent_requests',
    'invalid_idempotent_request', 'daily_quota_exceeded', 'monthly_quota_exceeded', 'rate_limit_exceeded',
  ].includes(code) ? code : null;
  const retryAfter = response.headers.get('retry-after');
  const seconds = Number(retryAfter);
  const delay = Number.isFinite(seconds) ? Math.max(0, seconds * 1000)
    : Math.max(0, Date.parse(retryAfter ?? '') - Date.now()) || 0;
  return new ReportProviderError(
    `resend_http_${status}${knownCode ? `_${knownCode}` : ''}`,
    status === 408 || status === 425 || status === 429 || status >= 500
      || (status === 409 && code === 'concurrent_idempotent_requests'),
    delay,
  );
}

function record(value: unknown): Snapshot {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Snapshot : {};
}

export function channelFailure(snapshot: Snapshot, channel: string): { code: string; retryAt?: number } | null {
  const failure = record(record(snapshot.delivery_failures)[channel]);
  if (typeof failure.code !== 'string') return null;
  return { code: failure.code, ...(typeof failure.retryAt === 'number' ? { retryAt: failure.retryAt } : {}) };
}

export function withChannelFailure(snapshot: Snapshot, channel: string, failure: ReportProviderError): Snapshot {
  const state = failure.retryable
    ? { code: failure.code, retryAt: Date.now() + failure.retryAfterMs }
    : { code: failure.code };
  return { ...snapshot, delivery_failures: { ...record(snapshot.delivery_failures), [channel]: state } };
}

export function reportOutcome(snapshot: Snapshot, activeChannels: string[]) {
  const delivered = record(snapshot.delivery_channels);
  const pending = activeChannels.filter((channel) => delivered[channel] !== true);
  const failures = pending.map((channel) => channelFailure(snapshot, channel));
  const sent = Object.values(delivered).includes(true);
  if (!pending.length) return { status: sent ? 'sent' : 'cancelled', error: null } as const;
  const codes = [...new Set(failures.flatMap((failure) => failure ? [failure.code] : []))];
  const partiallySent = sent || Object.values(record(snapshot.delivery_progress))
    .some((progress) => typeof record(progress).next === 'number' && Number(record(progress).next) > 0);
  const error = [partiallySent ? 'Partial report delivery' : 'Report delivery failed', ...codes].join(': ');
  const status = failures.every((failure) => failure && failure.retryAt === undefined) ? 'failed' : 'retry';
  return { status, error } as const;
}

type TelegramPart = { key: string; send: () => Promise<unknown> };

export async function sendReportParts(
  snapshot: Snapshot, channel: string, parts: TelegramPart[], save: (snapshot: Snapshot) => Promise<void>,
): Promise<void> {
  const plan = createHash('sha256').update(JSON.stringify(parts.map((part) => part.key))).digest('hex');
  const previous = record(record(snapshot.delivery_progress)[channel]);
  if (previous.plan && previous.plan !== plan) {
    throw new ReportProviderError('telegram_report_changed_after_partial_send', false);
  }
  const start = typeof previous.next === 'number' ? previous.next : 0;
  for (let index = start; index < parts.length; index += 1) {
    await parts[index].send();
    snapshot = {
      ...snapshot,
      delivery_progress: { ...record(snapshot.delivery_progress), [channel]: { plan, next: index + 1 } },
    };
    await save(snapshot);
  }
}
