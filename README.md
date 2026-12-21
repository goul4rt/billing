# @ogoulart/billing

Assinaturas com o gateway como adaptador, no molde dos plugins de assinatura do Better Auth (Stripe/Chargebee): `referenceId` (usuário ou organização), `upgrade` / `list` / `cancel` / `portal` e ganchos de ciclo de vida. A diferença é que **o estado é do app**: o gateway cobra e avisa, e a regra de acesso (`hasAccess`) e os gates de cada plano moram aqui. Trocar de gateway é escrever outro adaptador.

```
app ── createBilling ──► core.ts ──► Provider (stripe.ts | abacatepay.ts | fake)
                            └──────► Store (sql.ts: Prisma | postgres.js | memory)
gateway ── webhook ──► web.ts / fastify.ts (corpo cru) ──► core.handleWebhook
```

## Instalar

Sem registry: dependência git com tag. O pacote é TypeScript cru (Node ≥ 22.18 tira os tipos sozinho; no Next, ponha em `transpilePackages`).

```json
"@ogoulart/billing": "github:goul4rt/billing#v0.4.0"
```

Banco: `src/schema.sql` (esquema completo) ou as migrações em ordem: vindo da 0.1, `src/migrations/0002_catalog.sql`; vindo da 0.2, `src/migrations/0003_buyer.sql`; vindo da 0.3, `src/migrations/0004_partners.sql`.

## Uso

```ts
import { abacatepay, createBilling, fromPrisma, sqlStore } from '@ogoulart/billing';

export const billing = createBilling({
  provider: abacatepay({ apiKey, webhookSecret, methods: ['PIX'], namespace: 'meuapp' }),
  store: sqlStore(fromPrisma(prisma)),            // ou postgresStore(sql) com postgres.js
  // Gates: o tipo e o padrão (de quem não tem plano) são código; o valor de cada plano é catálogo.
  features: {
    sign: { type: 'flag', default: false, label: 'Assinatura de documentos' },
    usuarios: { type: 'limit', default: 1, label: 'Usuários' },   // null = sem limite
  },
  trustedOrigins: ['https://app.exemplo.com'],     // successUrl/cancelUrl/returnUrl só destas origens
  hooks: { onSubscriptionComplete: ({ subscription }) => { /* e-mail de boas-vindas */ } },
});

// o que o app consulta: padrão do código ← plano ← overrides do painel
const e = await billing.entitlements(workspaceId);
e.active;              // com acesso (pago, teste ou cortesia)
e.features.usuarios;   // 3
e.status;              // 'active' | 'trialing' | 'past_due' | 'canceled' | 'expired' | 'none'

// checkout (com cupom opcional); com outro plano em vigor, é troca
const { url } = await billing.upgrade({ user, referenceId: workspaceId, plan: 'completo', coupon: 'LANCAMENTO', successUrl, cancelUrl });

// teste do app (sem gateway) e cortesia
await billing.grant({ referenceId: workspaceId, plan: 'teste', kind: 'trial', until: seteDias });

// webhook (Next route handler)
export const POST = (req: Request) => webhookResponse(billing, req);
```

Planos fixos no código continuam valendo (`plans: [...]` em vez do catálogo).

## Catálogo e painel

`billing.admin` (autorize antes de chamar): `savePlan`, `saveCoupon`, `listCoupons`, `couponUses`, `setOverride` / `removeOverride` / `listOverrides`, `listSubscriptions`, `endSubscription`. O painel é do app; o pacote valida o que entra (nome do plano, valores dos gates conforme o registro, cupom de 1 a 99% ou valor fixo).

- **Preço editado não mexe em quem assina.** O valor fica congelado na assinatura (`amount`, `interval`), e o produto no gateway é chaveado pelo valor: preço novo, produto novo.
- **Gate editado vale na hora** para todo mundo do plano.
- **Override** fixa um gate para uma referência, com validade opcional (cortesia, cliente especial, "testa o módulo por 30 dias").
- **Plano interno** (`public: false`, ex.: o do teste) e **arquivado** não aparecem em `publicPlans` e não vendem.

## Regras que o core garante

- **A assinatura é de quem pagou** (`buyerId`). Só essa pessoa abre o portal e cancela; outro membro da mesma referência recebe 403 `not_the_buyer` e, se assinar depois, ganha um cliente próprio no gateway (não vê e-mail, cartão nem faturas de quem pagou antes). O admin encerra qualquer uma por `admin.endSubscription`.
- **Uma assinatura paga por referência.** `upgrade` trava a referência (`pg_advisory_xact_lock`): duas abas clicando juntas não abrem dois checkouts válidos.
- **Acesso = pago até `periodEnd`.** Cancelar não corta o acesso: para a cobrança no gateway e mantém até o fim do período (ou do teste). Estorno, chargeback perdido ou fim das retentativas cortam na hora.
- **`past_due` mantém acesso** enquanto o gateway tenta cobrar de novo.
- **Um checkout por vez.** Abrir outro checkout expira o anterior no gateway (`expireCheckout`). Se o antigo for pago mesmo assim e já houver outra assinatura em vigor, ou se a linha tiver sido encerrada pelo admin, a assinatura criada por ele não dá acesso e é cancelada no gateway (log `billing.orphan_activation`; se houve cobrança, o estorno é manual). Pago sozinho, vale. Dias de teste do gateway não viram crédito na troca.
- **Quem pagou abre o portal mesmo sem acesso à referência** (saiu, foi rebaixado): senão continuaria sendo cobrado sem ter onde cancelar. Assinar, listar e cancelar pelo app continuam exigindo acesso.
- **Preço anual tem o mesmo mínimo do gateway** (R$ 1,00). O mensal pode ser zero em plano grátis ou interno, que não vende.
- **Renovação conta do fim do período**, não da data do pagamento.
- **Troca de plano = nova assinatura.** A antiga só encerra quando a nova é paga (é cancelada no gateway); os dias pagos que sobraram viram dias a mais na nova. Teste e cortesia encerram sem crédito. Se o gateway cobrar a antiga depois, ela não reabre e é cancelada de novo.
- **Concedidas pelo app** (`trial`, `courtesy`) terminam em `periodEnd`, sem gateway nem cron: o acesso é calculado na leitura.
- **Cupom** vale em todas as cobranças da assinatura, uma vez por referência, com limite total, vigência e planos. O valor final não pode ficar abaixo de R$ 1,00 (para 100%, use cortesia).
- **Teste grátis do gateway: um por referência**, nunca na troca nem com cupom.
- **Webhook idempotente e atômico:** grava o evento e aplica na mesma transação. Retentativa (mesmo id) vira no-op; se a aplicação falha, nada fica gravado e o 500 faz o gateway reenviar.

## Pagamentos

Cada cobrança do gateway (fatura paga) e cada estorno viram uma linha em `billing.payments`, para toda referência: é o histórico de cobrança (`admin.listPayments(referenceId)`) e a base da comissão. O mesmo pagamento nunca entra duas vezes; o estorno parcial entra no histórico sem cortar o acesso. Hoje só a Stripe manda o valor; gateway sem valor não registra nada e o resto funciona igual.

## Revendedoras

Indicação com comissão: o cliente paga pelo gateway como qualquer um, e a revendedora ganha uma porcentagem de cada pagamento da referência que trouxe. O pacote garante as regras; o app faz as telas, diz quem manda na referência e o que "ver a referência" mostra.

```ts
createBilling({ ..., partners: { trialPlan: 'teste', trialHours: 24, holdDays: 30 } });

// admin (autorize antes)
const p = await billing.admin.savePartner({ userId, name: 'Fulana', code: 'fulana', commissionBps: 3000, maxCouponPercent: 20, trialQuota: 10 });
await billing.admin.balance(p.id);                          // { available, pending, paid, nextReleaseAt }
await billing.admin.createPayout(p.id, { paidAt, note: 'Pix' });
await billing.admin.endPartner(p.id, { endCommissions: false });

// dono da referência, pelo link (o app confere que ele manda nela)
await billing.referrals.attach({ code: 'fulana', referenceId, userId, viewAccess: true });
await billing.referrals.setViewAccess(referenceId, false);
await billing.referrals.canView(partnerUserId, referenceId);

// área da revendedora
await billing.partners.overview(userId, { since: inicioDoMes });  // clientes, pagamentos com comissão, saldos, números
await billing.partners.saveCoupon(userId, { code: 'FULANA10', value: 10 });
await billing.partners.grantTrial(userId, referenceId);
```

- **Vínculo** é da referência, para sempre (troca de plano, cancelamento e volta). Só vincula referência que **nunca pagou** (teste do gateway sem cobrança, teste do app e cortesia não contam) e sem outra revendedora; o primeiro fica. A revendedora não vincula a si mesma nem usa o próprio cupom. O admin desfaz um vínculo (o histórico fica, e a referência fica livre).
- **Comissão** = valor pago (com cupom, sem taxa do gateway) × taxa do momento, congelada no lançamento. Entra num repasse `holdDays` depois do pagamento; estorno vira lançamento negativo na hora, na taxa do pagamento estornado. Pagamento anterior ao vínculo não gera comissão.
- **Repasse** junta o disponível (o pendente fica); só sai com saldo positivo. Quem paga (Pix, transferência) é o admin, fora do pacote.
- **Desligar** tira a área, o link e os cupons. Com `endCommissions`, os pagamentos seguintes não geram comissão; sem, continuam.
- **Cupom da revendedora**: só porcentagem, até o teto dela. Pagar com ele numa referência livre que nunca pagou cria o vínculo (`source: 'coupon'`).
- **Teste da revendedora**: concessão `trial` do `trialPlan` por `trialHours`; só em cliente dela, sem acesso agora, um por referência para sempre, `trialQuota` em 30 dias corridos. Não gasta o teste do gateway.
- **A revendedora nunca vê quem pagou** nem ids do gateway: `overview` não devolve `buyerId`.

## Gateways

| | AbacatePay | Stripe |
|---|---|---|
| Métodos | Cartão e Pix Automático | Os do Dashboard (cartão, boleto, Pix Automático) |
| Cancelar no fim do ciclo | não (API cancela na hora; o core segura o acesso) | sim (`cancel_at_period_end`) |
| Portal | sim (sem URL de volta) | sim |
| Origem do webhook | `?webhookSecret=` + HMAC `X-Webhook-Signature` | `Stripe-Signature` |

Um adaptador novo implementa `Provider` (`types.ts`): `ensurePrice`, `ensureCustomer`, `createCheckout`, `cancel`, `portal`, `parseWebhook` (traduz para `BillingEvent`; pode ser assíncrono) e, opcional, `findSubscription`.

## Stripe: configuração

```ts
import { stripe } from '@ogoulart/billing';
const provider = stripe({ apiKey: process.env.STRIPE_SECRET_KEY!, webhookSecret: process.env.STRIPE_WEBHOOK_SECRET!, namespace: 'meuapp' });
```

1. **Sandbox para desenvolver**, não o modo de teste compartilhado nem a conta real. Um sandbox para o dev local e outro para a CI.
2. **Chave restrita (`rk_`)**, uma por ambiente, nunca a de acesso total (`sk_`). Permissões: escrita em Products, Prices, Customers, Checkout Sessions, Subscriptions e Customer portal; leitura em Invoices e Charges. Política de IP na chave de produção.
3. **Webhook** `https://SEU_APP/<rota>/webhook/stripe` com os eventos `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid`, `invoice.payment_failed`, `charge.refunded` e `charge.dispute.closed`. Para avisar a equipe (sem mexer no acesso), some `charge.dispute.created` e `radar.early_fraud_warning.created` e trate no `onEvent`.
4. **Métodos de pagamento** no Dashboard (o adaptador não manda `payment_method_types`). Pix em assinatura é o Pix Automático, ligado em Configurações > Formas de pagamento.
5. **Portal do cliente** configurado no Dashboard (cancelar, trocar cartão). Cancelar pelo portal chega como `customer.subscription.deleted` no fim do período.
6. Versão da API fixa em `STRIPE_API_VERSION`; o endpoint de webhook deve ser criado na mesma versão.

Como o adaptador decide:

- **Fim das retentativas:** `customer.subscription.deleted` com motivo `payment_failed` corta o acesso. Se a conta estiver em "marcar como não paga" ou a assinatura for pausada, a Stripe manda `updated` com `unpaid`/`paused`: o adaptador corta o acesso e cancela a assinatura lá. Em Billing > Cobranças recorrentes, prefira "cancelar a assinatura" e um número curto de retentativas (o acesso segue durante elas).
- **Ativação** vem da assinatura (`customer.subscription.created` já ativa ou em teste, ou `updated` saindo de `incomplete`): com boleto e Pix o checkout termina antes do pagamento cair.
- **Renovação** é `invoice.paid` com `billing_reason = subscription_cycle` (inclui a primeira cobrança depois do teste).
- **Estorno total e contestação perdida** cortam o acesso: o adaptador acha a assinatura pelo PaymentIntent → `invoice_payments` → `invoice.parent.subscription_details`. Reembolso parcial e contestação aberta não cortam.
- **Cancelar pela pessoa** vira `cancel_at_period_end`; troca de plano e estorno encerram na hora. Cancelar ou desfazer pelo portal (`cancel_at_period_end` ou `cancel_at`) chega como `subscription.cancel_scheduled`.
- **Portal com configuração própria** (criada uma vez por `namespace`, metadata `billing_ns`): cancelar no fim do período, trocar a forma de pagamento e ver faturas. Suspender e trocar de plano ficam desligados, porque o pacote não traduz esses eventos.
- O que fica em `billing.events` é um recibo: id e tipo do evento, id, tipo e status do objeto. E-mail, nome e endereço de quem paga ficam só na Stripe.
- Preço: um Product por plano (`<namespace>_<plano>`) e um Price por valor e intervalo, achado pela `lookup_key`. Trimestre e semestre viram mês com `interval_count`. O teste grátis vai no Checkout (`trial_period_days`).

## AbacatePay: configuração

1. Conta em produção exige CNPJ (análise de até 3 dias úteis).
2. Chave de API com `PRODUCT:CREATE`, `PRODUCT:READ`, `CUSTOMER:CREATE`, `SUBSCRIPTION:CREATE`, `SUBSCRIPTION:READ`, `SUBSCRIPTION:DELETE` e a do portal do cliente (as permissões não mudam depois; para mudar, crie outra chave).
3. Webhook `https://SEU_APP/<rota>/webhook/abacatepay?webhookSecret=...` com um `secret` longo e os eventos `subscription.completed`, `subscription.trial_started`, `subscription.renewed`, `subscription.payment_failed`, `subscription.cancelled`, `checkout.refunded`, `checkout.lost`. A loja aceita vários webhooks (um por app).
4. **Dois apps na mesma loja:** dê um `namespace` a cada um (vira prefixo do `externalId` dos produtos). Eventos de assinaturas do outro app são ignorados (não acham assinatura).
5. Limites do gateway que moldam o pacote: Pix Automático não tem teste grátis e não muda o valor depois de criado; cupom nativo só vale no cartão, sem teste e só na 1ª cobrança (por isso o cupom é do pacote, como preço derivado); cliente é deduplicado por CPF/CNPJ, e-mail ou celular, e o `metadata` fica o do primeiro cadastro.
6. Teste em Dev mode: cartão `4242 4242 4242 4242`; Pix simulado por `POST /transparents/simulate-payment`.

## Testes

`node --test 'src/**/*.test.ts'`. Com `BILLING_TEST_PG=postgres://.../billing_test` (o nome do banco precisa ter "test": ele é apagado e recriado), a suíte de revendedoras roda também contra o Postgres. Cobre: ciclo de vida com o gateway falso, assinatura e tradução dos webhooks da Stripe (com estorno resolvido pela API falsa), idempotência, teste grátis, estorno, troca de plano com crédito, cupom, overrides, concedidas, segurança das URLs, HMAC e tradução dos eventos com o payload da documentação da AbacatePay.

## Fora por enquanto

Assentos, cupom só na 1ª cobrança (precisa de cartão), `restore` (nenhum gateway atual reativa assinatura cancelada).

## Licença

MIT
