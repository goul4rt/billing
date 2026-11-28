import type { Billing } from './core.ts';
import { WebhookError } from './types.ts';

/**
 * Webhook com Request/Response da Web (Next route handler, Hono, Bun, Deno). O HMAC é sobre os bytes
 * recebidos: lê o corpo como texto, sem parse.
 *   export const POST = (req: Request) => webhookResponse(billing, req, { onError: (e) => log.error(e) });
 */
export async function webhookResponse(billing: Billing, request: Request, opts: { onError?: (e: unknown) => void } = {}): Promise<Response> {
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const rawBody = await request.text();
  if (rawBody.length > 256 * 1024) return json(413, { error: 'body_too_large' });
  const u = new URL(request.url);
  try {
    const r = await billing.handleWebhook({
      rawBody,
      headers: Object.fromEntries(request.headers.entries()),
      query: Object.fromEntries(u.searchParams.entries()),
    });
    return json(200, { ok: true, duplicate: r.duplicate });
  } catch (e) {
    // 4xx: o gateway não tenta de novo (segredo errado não melhora). 5xx: tenta de novo.
    if (e instanceof WebhookError) return json(e.status, { error: e.code });
    opts.onError?.(e);
    return json(500, { error: 'webhook_failed' });
  }
}
