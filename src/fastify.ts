import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import type { Billing, User } from './core.ts';
import { BillingError, WebhookError } from './types.ts';

export type FastifyBillingOptions = {
  billing: Billing;
  /** Quem está logado. `null` vira 401. Rode a autenticação no `preHandler`. */
  getUser(request: FastifyRequest): Promise<User | null>;
  preHandler?: preHandlerHookHandler;
};

const texto = (v: unknown, max = 2048) => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : undefined);

function erro(reply: FastifyReply, e: unknown) {
  if (e instanceof BillingError) {
    if (e.status >= 500) reply.log.error({ code: e.code, detail: e.message }, 'billing: falha no gateway');
    return reply.status(e.status).send({ error: e.code });
  }
  throw e;
}

/**
 * Rotas (registre com `prefix`, ex.: '/v1/billing'):
 *   GET  /plans                      planos públicos
 *   GET  /subscription/list          assinaturas com acesso + a última
 *   GET  /access                     { active, plan, limits }
 *   POST /subscription/upgrade       { plan, annual?, referenceId?, successUrl, cancelUrl } -> { url }
 *   POST /subscription/cancel        { referenceId? }
 *   POST /subscription/portal        { referenceId?, returnUrl } -> { url }
 *   POST /webhook/:provider          corpo cru, validado pelo adaptador do gateway
 */
export async function billingRoutes(app: FastifyInstance, o: FastifyBillingOptions) {
  const { billing } = o;

  app.get('/plans', async () => ({
    enabled: true,
    provider: billing.provider.id,
    plans: (await billing.publicPlans()).map((p) => ({ name: p.name, title: p.title, description: p.description ?? null, price: { amount: p.price.amount, interval: p.price.interval }, annual: p.annual ? { amount: p.annual.amount, interval: p.annual.interval } : null, limits: p.limits ?? {}, features: p.features ?? {}, freeTrial: p.freeTrial ?? null })),
  }));

  await app.register(async (privado) => {
    if (o.preHandler) privado.addHook('preHandler', o.preHandler);
    const usuario = async (request: FastifyRequest) => {
      const u = await o.getUser(request);
      if (!u) throw new BillingError('unauthorized', 401);
      return u;
    };
    const corpo = (r: FastifyRequest) => (r.body && typeof r.body === 'object' ? (r.body as Record<string, unknown>) : {});

    privado.get('/access', async (request, reply) => {
      try {
        const u = await usuario(request);
        const ref = texto((request.query as Record<string, unknown>)?.referenceId, 200);
        if (ref && ref !== u.id) await billing.list({ user: u, referenceId: ref }); // reaproveita a autorização
        const a = await billing.access(ref ?? u.id);
        return { active: a.active, plan: a.plan, limits: a.limits };
      } catch (e) {
        return erro(reply, e);
      }
    });
    privado.get('/subscription/list', async (request, reply) => {
      try {
        return await billing.list({ user: await usuario(request), referenceId: texto((request.query as Record<string, unknown>)?.referenceId, 200) });
      } catch (e) {
        return erro(reply, e);
      }
    });
    privado.post('/subscription/upgrade', { config: { rateLimit: { max: 10, timeWindow: '10 minutes' } } }, async (request, reply) => {
      try {
        const b = corpo(request);
        const plan = texto(b.plan, 64);
        const successUrl = texto(b.successUrl);
        const cancelUrl = texto(b.cancelUrl);
        if (!plan || !successUrl || !cancelUrl) throw new BillingError('invalid_body', 400);
        return await billing.upgrade({ user: await usuario(request), referenceId: texto(b.referenceId, 200), plan, annual: b.annual === true, coupon: texto(b.coupon, 32) ?? null, successUrl, cancelUrl });
      } catch (e) {
        return erro(reply, e);
      }
    });
    privado.post('/subscription/cancel', async (request, reply) => {
      try {
        const s = await billing.cancel({ user: await usuario(request), referenceId: texto(corpo(request).referenceId, 200) });
        return { subscription: s };
      } catch (e) {
        return erro(reply, e);
      }
    });
    privado.post('/subscription/portal', async (request, reply) => {
      try {
        const b = corpo(request);
        const returnUrl = texto(b.returnUrl);
        if (!returnUrl) throw new BillingError('invalid_body', 400);
        return await billing.portal({ user: await usuario(request), referenceId: texto(b.referenceId, 200), returnUrl });
      } catch (e) {
        return erro(reply, e);
      }
    });
  });

  // O HMAC é sobre os bytes recebidos: neste escopo o JSON chega como texto, sem parse.
  await app.register(async (gancho) => {
    gancho.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: 256 * 1024 }, (_req, body, done) => done(null, body));
    gancho.post('/webhook/:provider', { config: { rateLimit: false } }, async (request, reply) => {
      if ((request.params as { provider: string }).provider !== billing.provider.id) return reply.status(404).send({ error: 'unknown_provider' });
      try {
        const r = await billing.handleWebhook({
          rawBody: typeof request.body === 'string' ? request.body : '',
          headers: request.headers,
          query: request.query as Record<string, string | undefined>,
        });
        return { ok: true, duplicate: r.duplicate };
      } catch (e) {
        // 4xx: o gateway não tenta de novo (segredo errado não melhora). 5xx: tenta de novo.
        if (e instanceof WebhookError) {
          request.log.warn({ code: e.code }, 'billing: webhook recusado');
          return reply.status(e.status).send({ error: e.code });
        }
        request.log.error({ err: e }, 'billing: webhook falhou; o gateway vai reenviar');
        return reply.status(500).send({ error: 'webhook_failed' });
      }
    });
  });
}
