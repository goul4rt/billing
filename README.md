# @ogoulart/billing

Assinaturas com o gateway como adaptador, no molde dos plugins de assinatura do Better Auth (Stripe/Chargebee): `referenceId` (usuário ou organização), `upgrade` / `list` / `cancel` / `portal` e ganchos de ciclo de vida. A diferença é que **o estado é do app**: o gateway cobra e avisa, e a regra de acesso (`hasAccess`) e os gates de cada plano moram aqui. Trocar de gateway é escrever outro adaptador.

```
app ── createBilling ──► core.ts ──► Provider (abacatepay.ts | fake)
                            └──────► Store (sql.ts: Prisma | postgres.js | memory)
gateway ── webhook ──► web.ts / fastify.ts (corpo cru) ──► core.handleWebhook
```

## Instalar

Sem registry: dependência git com tag. O pacote é TypeScript cru (Node ≥ 22.18 tira os tipos sozinho; no Next, ponha em `transpilePackages`).

```json
"@ogoulart/billing": "github:goul4rt/billing#v0.2.0"
```

Banco: `src/schema.sql` (esquema completo) ou, vindo da 0.1, `src/migrations/0002_catalog.sql`.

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

- **Uma assinatura paga por referência.** `upgrade` trava a referência (`pg_advisory_xact_lock`): duas abas clicando juntas não abrem dois checkouts válidos.
- **Acesso = pago até `periodEnd`.** Cancelar não corta o acesso: para a cobrança no gateway e mantém até o fim do período (ou do teste). Estorno, chargeback perdido ou fim das retentativas cortam na hora.
- **`past_due` mantém acesso** enquanto o gateway tenta cobrar de novo.
- **Renovação conta do fim do período**, não da data do pagamento.
- **Troca de plano = nova assinatura.** A antiga só encerra quando a nova é paga (é cancelada no gateway); os dias pagos que sobraram viram dias a mais na nova. Teste e cortesia encerram sem crédito. Se o gateway cobrar a antiga depois, ela não reabre e é cancelada de novo.
- **Concedidas pelo app** (`trial`, `courtesy`) terminam em `periodEnd`, sem gateway nem cron: o acesso é calculado na leitura.
- **Cupom** vale em todas as cobranças da assinatura, uma vez por referência, com limite total, vigência e planos. O valor final não pode ficar abaixo de R$ 1,00 (para 100%, use cortesia).
- **Teste grátis do gateway: um por referência**, nunca na troca nem com cupom.
- **Webhook idempotente e atômico:** grava o evento e aplica na mesma transação. Retentativa (mesmo id) vira no-op; se a aplicação falha, nada fica gravado e o 500 faz o gateway reenviar.

## Gateways

| | AbacatePay | Stripe (a escrever) |
|---|---|---|
| Métodos | Cartão e Pix Automático | Cartão, boleto |
| Cancelar no fim do ciclo | não (API cancela na hora; o core segura o acesso) | sim (`cancel_at_period_end`) |
| Portal | sim (sem URL de volta) | sim |
| Origem do webhook | `?webhookSecret=` + HMAC `X-Webhook-Signature` | `Stripe-Signature` |

Um adaptador novo implementa `Provider` (`types.ts`): `ensurePrice`, `ensureCustomer`, `createCheckout`, `cancel`, `portal`, `parseWebhook` (traduz para `BillingEvent`) e, opcional, `findSubscription`.

## AbacatePay: configuração

1. Conta em produção exige CNPJ (análise de até 3 dias úteis).
2. Chave de API com `PRODUCT:CREATE`, `PRODUCT:READ`, `CUSTOMER:CREATE`, `SUBSCRIPTION:CREATE`, `SUBSCRIPTION:READ`, `SUBSCRIPTION:DELETE` e a do portal do cliente (as permissões não mudam depois; para mudar, crie outra chave).
3. Webhook `https://SEU_APP/<rota>/webhook/abacatepay?webhookSecret=...` com um `secret` longo e os eventos `subscription.completed`, `subscription.trial_started`, `subscription.renewed`, `subscription.payment_failed`, `subscription.cancelled`, `checkout.refunded`, `checkout.lost`. A loja aceita vários webhooks (um por app).
4. **Dois apps na mesma loja:** dê um `namespace` a cada um (vira prefixo do `externalId` dos produtos). Eventos de assinaturas do outro app são ignorados (não acham assinatura).
5. Limites do gateway que moldam o pacote: Pix Automático não tem teste grátis e não muda o valor depois de criado; cupom nativo só vale no cartão, sem teste e só na 1ª cobrança (por isso o cupom é do pacote, como preço derivado); cliente é deduplicado por CPF/CNPJ, e-mail ou celular, e o `metadata` fica o do primeiro cadastro.
6. Teste em Dev mode: cartão `4242 4242 4242 4242`; Pix simulado por `POST /transparents/simulate-payment`.

## Testes

`node --test 'src/**/*.test.ts'`: ciclo de vida com o gateway falso, idempotência, teste grátis, estorno, troca de plano com crédito, cupom, overrides, concedidas, segurança das URLs, HMAC e tradução dos eventos com o payload da documentação da AbacatePay.

## Fora por enquanto

Assentos, cupom só na 1ª cobrança (precisa de cartão), `restore` (nenhum gateway atual reativa assinatura cancelada).

## Licença

MIT
