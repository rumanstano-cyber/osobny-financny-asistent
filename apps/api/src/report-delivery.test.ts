import assert from 'node:assert/strict';
import test from 'node:test';
import { GrammyError } from 'grammy';
import { channelFailure, ReportProviderError, reportOutcome, resendReportError, sendReportParts, telegramReportError, withChannelFailure } from './report-delivery.js';
import { sendTelegramWithRetry } from './reports.js';

function telegramError(error_code: number, description: string, retry_after?: number) {
  return new GrammyError('Telegram error', {
    ok: false, error_code, description, parameters: { retry_after },
  }, 'sendMessage', {});
}

test('blocked, deactivated and unknown Telegram recipients are rejected once', async () => {
  for (const [status, description, code] of [
    [403, 'Forbidden: bot was blocked by the user', 'telegram_bot_blocked'],
    [403, 'Forbidden: user is deactivated', 'telegram_user_deactivated'],
    [400, 'Bad Request: chat not found', 'telegram_chat_not_found'],
    [400, 'Bad Request: message is too long', 'telegram_http_400'],
  ] as const) {
    let attempts = 0;
    await assert.rejects(sendTelegramWithRetry(async () => {
      attempts++;
      throw telegramError(status, description);
    }, { sleep: async () => assert.fail('Unexpected retry') }), { message: code, retryable: false });
    assert.equal(attempts, 1);
  }
});

test('Telegram retries a short flood wait and defers longer waits to a later run', async () => {
  const sleeps: number[] = [];
  let attempts = 0;
  await sendTelegramWithRetry(async () => {
    if (++attempts === 1) throw telegramError(429, 'Too Many Requests', 2);
  }, { sleep: async (ms) => { sleeps.push(ms); } });
  assert.deepEqual(sleeps, [2000]);
  const failure = telegramReportError(telegramError(429, 'Too Many Requests', 60));
  assert.deepEqual(failure && [failure.retryable, failure.retryAfterMs], [true, 60_000]);
  await assert.rejects(sendTelegramWithRetry(async () => {
    throw telegramError(429, 'Too Many Requests', 60);
  }, { sleep: async () => assert.fail('Unexpected immediate retry') }), { retryAfterMs: 60_000 });
});

test('Resend distinguishes sender configuration and transient errors using sanitized diagnostics', async () => {
  const restricted = await resendReportError(new Response(JSON.stringify({
    name: 'validation_error', message: 'You can only send testing emails to your own email address (test@example.invalid).',
  }), { status: 403 }));
  assert.equal(restricted.code, 'resend_test_recipients_only');
  assert.equal(restricted.retryable, false);
  const throttled = await resendReportError(new Response('{}', { status: 429, headers: { 'Retry-After': '120' } }));
  assert.equal(throttled.retryable, true);
  assert.equal(throttled.retryAfterMs, 120_000);
  assert.equal((await resendReportError(new Response('{}', { status: 503 }))).retryable, true);
  assert.equal((await resendReportError(new Response('{}', { status: 422 }))).retryable, false);
});

test('a permanently failed email remains partial even after Telegram succeeds', () => {
  const telegram = 'telegram:user-a';
  const email = 'email:user-a';
  const sent = { delivery_channels: { [telegram]: true } };
  const delayed = withChannelFailure(sent, email, new ReportProviderError('resend_http_429', true, 60000));
  assert.equal(reportOutcome(delayed, [telegram, email]).status, 'retry');
  assert.ok(channelFailure(delayed, email)!.retryAt! > Date.now());
  const permanent = withChannelFailure(delayed, email, new ReportProviderError('resend_test_recipients_only', false));
  assert.deepEqual(reportOutcome(permanent, [telegram, email]), {
    status: 'failed', error: 'Partial report delivery: resend_test_recipients_only',
  });
  assert.equal(reportOutcome(permanent, [telegram, email, 'telegram:user-b']).status, 'retry');
  assert.equal(reportOutcome({ ...permanent, delivery_channels: { [telegram]: true, [email]: true } }, [telegram, email]).status, 'sent');
});

test('Telegram resumes after the last persisted part without sending the first part twice', async () => {
  const channel = 'telegram:user-a';
  const sent: string[] = [];
  let snapshot: Record<string, unknown> = {};
  const save = async (value: typeof snapshot) => { snapshot = value; };
  let fail = true;
  const parts = [
    { key: 'photo', send: async () => sent.push('photo') },
    { key: 'text', send: async () => {
      if (fail) throw new Error('Temporary error');
      sent.push('text');
    } },
  ];
  await assert.rejects(sendReportParts(snapshot, channel, parts, save), /Temporary error/);
  assert.match(reportOutcome(snapshot, [channel]).error!, /Partial report delivery/);
  await assert.rejects(sendReportParts(snapshot, channel, [{ ...parts[0], key: 'changed photo' }, parts[1]], save),
    { message: 'telegram_report_changed_after_partial_send' });
  fail = false;
  await sendReportParts(snapshot, channel, parts, save);
  await sendReportParts(snapshot, channel, parts, save);
  assert.deepEqual(sent, ['photo', 'text']);
});
