import type { Bindings, QueueJob } from '../env';
import { newId, nowIso } from '../lib/crypto';
import { putBlob } from '../lib/storage';
import { processInboundRawJob } from './inbound';
import { processDueScheduled, processOutboundDelivery, requeueDeferredDeliveries, runCron } from './outbound';
import { setSystemState } from './shared';

export interface QueueJobResult {
  retry?: boolean;
  delaySeconds?: number;
}

export async function processQueueJob(env: Bindings, job: QueueJob): Promise<QueueJobResult> {
  switch (job.type) {
    case 'outbound': {
      if (!job.deliveryId) return {};
      const result = await processOutboundDelivery(env, job.deliveryId);
      return result.retryable ? { retry: true, delaySeconds: result.delaySeconds || 30 } : {};
    }
    case 'inbound_raw': {
      await processInboundRawJob(env, job);
      return {};
    }
    case 'dispatch_due': {
      await processDueScheduled(env);
      return {};
    }
    case 'retry_deferred': {
      await requeueDeferredDeliveries(env);
      return {};
    }
    default:
      return {};
  }
}

export async function queueHandler(batch: MessageBatch<QueueJob>, env: Bindings, _ctx: ExecutionContext): Promise<void> {
  // Process sequentially so grouped external deliveries do not race each other.
  for (const message of batch.messages) {
    try {
      const result = await processQueueJob(env, message.body);
      if (result.retry) {
        message.retry({ delaySeconds: Math.min(300, Math.max(10, result.delaySeconds || 30)) });
      } else {
        message.ack();
      }
    } catch (err) {
      console.error('queue job failed', message.body?.type, err);
      const attempts = Number((message as unknown as { attempts?: number }).attempts || 1);
      if (attempts >= 4) {
        message.ack();
      } else {
        message.retry({ delaySeconds: 30 });
      }
    }
  }
  await setSystemState(env, 'queue_last_processed_at', nowIso());
}

export async function scheduledHandler(_controller: ScheduledController, env: Bindings, ctx: ExecutionContext): Promise<void> {
  ctx.waitUntil(runCron(env));
}

/**
 * Cloudflare Email Routing entry point. Raw messages are written to D1 blob
 * storage and queued for parsing so the SMTP handshake stays fast and bounded.
 */
export async function emailHandler(message: ForwardableEmailMessage, env: Bindings, ctx: ExecutionContext): Promise<void> {
  const maxBytes = 30 * 1024 * 1024;
  let raw: ArrayBuffer;
  try {
    raw = await new Response(message.raw).arrayBuffer();
  } catch (err) {
    console.error('failed to read inbound raw message', err);
    try {
      message.setReject('Could not read message');
    } catch {
      // Ignore reject errors.
    }
    return;
  }
  if (raw.byteLength > maxBytes) {
    try {
      message.setReject('Message exceeds the 30 MB size limit');
    } catch {
      // Ignore reject errors.
    }
    return;
  }
  const key = `raw-inbound/${newId('raw')}.eml`;
  await putBlob(env, key, raw, { contentType: 'message/rfc822' });
  const auth = message.headers?.get?.('authentication-results') || message.headers?.get?.('received-spf') || '';
  const envelopeTo = Array.isArray(message.to) ? message.to.join(',') : String(message.to || '');
  const job: QueueJob = {
    type: 'inbound_raw',
    storageKey: key,
    envelopeFrom: message.from || '',
    envelopeTo,
    receivedAt: nowIso(),
    authResults: auth,
  };
  try {
    await env.EMAIL_QUEUE.send(job);
  } catch (err) {
    console.error('inbound queue send failed; processing inline', err);
    ctx.waitUntil(
      processInboundRawJob(env, job).catch((inner) => console.error('inline inbound processing failed', inner)),
    );
  }
}
