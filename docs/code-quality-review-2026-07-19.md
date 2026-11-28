# Revisão de qualidade de código — 2026-07-19

Varredura de qualidade (não-funcional) em todo o monorepo: `apps/api`, `apps/web`,
`apps/driver`, `packages/shared` e configs de raiz. Foco: gambiarras, valores
hardcoded desnecessários, duplicação, anti-padrões e observabilidade — **não** caça a
bugs. Cada item traz local, por que é ruim e sugestão concreta.

> Escopo: revisão realizada na branch `fix/mercado-pago-webhook-security`. Nenhum
> arquivo foi alterado por esta revisão. Severidade é relativa a este projeto
> (alvo ~5–10 mil pedidos/mês), não a "escala de milhões".

## Resumo

| Severidade | Qtd | Tema dominante |
|---|---|---|
| HIGH | 1 | token de sessão em `localStorage` |
| MEDIUM | 10 | duplicação (client HTTP, push, detectores 23505) + observabilidade |
| LOW | 12 | magic numbers / hardcode pontual e padrões frágeis |

**Verificado e OK (não são problemas):** o `*-firebase-adminsdk-*.json` na raiz está
**git-ignored e não commitado**; os `.env.development` versionados contêm apenas
chaves públicas/de teste (Firebase web, MP `TEST-` public key, Turnstile dummy
`1x0000…`); credenciais `postgres/postgres` no `docker-compose.yml` são só dev local;
os casts `as unknown as BucketRow[]` em `security/rate-limit.ts` são o padrão do
Drizzle `db.execute`; `confirm()/alert()` na UI são escolha intencional (UI
utilitária, design adiado). O código de assinatura/HMAC/lease do webhook é
produção-grade.

---

## HIGH

### H1 — Access + refresh token persistidos em `localStorage`
- **Local:** `apps/web/src/stores/auth.ts:160-168` (`persist()`), e o mesmo padrão no fluxo do `apps/driver`.
- **Problema:** `persist()` grava `user`, `accessToken` **e** `refreshToken` em `localStorage`.
- **Por que é ruim:** `localStorage` é legível por qualquer script injetado (XSS). Um refresh token de longa duração ali = tomada de conta completa. O `lib/api.ts` já usa `credentials: 'include'`, então o refresh token poderia viver num cookie `HttpOnly; Secure` gerenciado pelo servidor.
- **Sugestão:** mover o refresh token para cookie `HttpOnly; Secure; SameSite`; em `localStorage` persistir no máximo o perfil do usuário e, se necessário, um access token de curta duração. Rotacionar no refresh (o backend já tem rotação de família de tokens).

---

## MEDIUM

### M1 — Client HTTP (`lib/api.ts`) duplicado byte-a-byte entre web e driver
- **Local:** `apps/web/src/lib/api.ts` ≡ `apps/driver/src/lib/api.ts` (idêntico via `diff`).
- **Por que é ruim:** duas cópias de auth/refresh/parse-de-erro divergem de forma independente; um fix precisa ser aplicado duas vezes.
- **Sugestão:** extrair o client `api()` para `packages/shared`, parametrizando `BASE_URL` e o provedor de token; importar nos dois apps.

### M2 — Wiring de Firebase Web Push duplicado entre web e driver
- **Local:** `apps/web/src/lib/push.ts` × `apps/driver/src/lib/push.ts` (~60 linhas iguais: `values`, `pushConfigured`, `supported`, `workerUrl`, `decodeVapidKey`, `runtime`, tipo `Runtime`; só audiência/áudio diferem).
- **Por que é ruim:** copy-paste de ciclo de vida sensível; a parte compartilhada já poderia viver em `@delivery/shared`.
- **Sugestão:** `createFirebaseWebPushDependencies(config, { client, installationKey })` em `packages/shared`; manter só o específico por app.

### M3 — Cinco detectores de unique-violation Postgres (`'23505'`) espalhados
- **Local:** `apps/api/src/services/auth.service.ts:31`, `order.service.ts:42`, `offer.service.ts:16`, `shift.service.ts:18`, `shift-proposal.service.ts:15` (dois idênticos; três "cause-chain walkers" com profundidade diferente 4 vs 5). Nota: `payments/webhook-inbox.service.ts` tem ainda outro detector do mesmo tipo.
- **Por que é ruim:** duplicação com a SQLSTATE mágica `'23505'` espalhada; comportamento diverge entre cópias (limite de profundidade da cadeia de `cause` inconsistente).
- **Sugestão:** um helper compartilhado `isUniqueViolation(err)` / `uniqueConstraintName(err)` em `lib/`, com `const PG_UNIQUE_VIOLATION = '23505'` e uma única varredura da cadeia de `cause`.

### M4 — `catch` que engole o erro no laço de reconciliação de pagamentos
- **Local:** `apps/api/src/payments/reconciliation.service.ts:71,165,180,198,206,212` (`catch { summary.stageFailures++ }`).
- **Por que é ruim:** num laço de reconciliação financeira só sobrevive um contador; ops não consegue saber qual stage/linha/pagamento falhou nem o porquê (`failureClass`, mensagem, stack perdidos). Incidente vira indiagnosticável.
- **Sugestão:** logar o erro (nome do stage + id da linha/pagamento + `failureClass`, sanitizado, sem PII) antes de incrementar `stageFailures`.

### M5 — Config de push-dispatch `{ limit:10, externalRequestBudget:11, concurrency:3 }` copiada em 5+ lugares
- **Local:** `apps/api/src/index.ts:73-78,88-93,97-99`, `payments/webhook-inbox.service.ts:178`, `payments/operation-background.service.ts:17`.
- **Por que é ruim:** magic numbers duplicados; a relação `externalRequestBudget: 11` vs `limit: 10` é *load-bearing* (ver `push/outbox.service.ts`). Ajustar exige editar todos os sites e silenciosamente diverge se um for esquecido.
- **Sugestão:** `const DEFAULT_PUSH_DISPATCH_OPTIONS = { limit:10, externalRequestBudget:11, concurrency:3 }` e passar `{ ...DEFAULT_PUSH_DISPATCH_OPTIONS, now }`.

### M6 — Padrão `waitUntil(promise.catch(()=>undefined))` + try/catch inline repetido
- **Local:** `apps/api/src/routes/webhooks.ts:31`, `routes/orders.ts:184`, `routes/store-orders.ts:55-58`; já existe uma variante extraída em `push/schedule.ts`, então o código está inconsistente.
- **Por que é ruim:** copy-paste de um padrão sutil de concorrência (background em runtime sem `ExecutionContext`).
- **Sugestão:** um helper `runInBackground(c, promise)` (espelhando o `scheduleDuePush`) usado em todos os sites.

### M7 — `catch {}` na limpeza de identidade loga `failureClass` hardcoded `'UNEXPECTED'`
- **Local:** `apps/api/src/index.ts:62-64`.
- **Por que é ruim:** o erro real é descartado e toda falha é rotulada `UNEXPECTED`, então um bug recorrente na limpeza fica invisível. Inconsistente com o ramo de email logo acima, que classifica via `emailFailureClass`.
- **Sugestão:** capturar o erro e logar a mensagem/classe real.

### M8 — `catch { failed++ }` no sweep de expiração de amendments
- **Local:** `apps/api/src/services/amendment.service.ts:194`.
- **Por que é ruim:** só o contador sobrevive; a causa de amendments "presos" fica invisível.
- **Sugestão:** logar o erro (com `orderId`/`amendmentId`) antes de `failed++`.

### M9 — Fallback de API URL + builder de `mediaUrl` duplicados em 8 arquivos (web)
- **Local:** `apps/web/src/lib/api.ts:14` e repetido em `HomeView`, `StoreCatalogView`, `SearchView`, `StoreProfileView`, `ProductFormView`, `StoreOrdersView`, `AdminReturnsView` (`import.meta.env.VITE_API_URL ?? 'http://localhost:8787'` + `${API_URL}/media/${key}`).
- **Por que é ruim:** o fallback `localhost` e o formato da URL de mídia precisam mudar em 8 lugares; se a env var de prod faltar, embarca `localhost` silenciosamente.
- **Sugestão:** exportar `API_BASE` e `mediaUrl(key)` de `lib/api.ts` e importar em todo lugar; remover o fallback `localhost` (ou centralizá-lo uma única vez).

### M10 — Polling de 1s em várias telas, redundante com push + revalidação por foco
- **Local:** `apps/web/src/views/store/StoreOrdersView.vue:158` (`setInterval(load, 1_000)` disparando `Promise.all` de ~5 endpoints), `apps/web/src/views/OrderTrackingView.vue:92`, `apps/driver/src/views/AvailableView.vue:103`, `apps/driver/src/views/DeliveriesView.vue:90`.
- **Por que é ruim:** ~5 req/s por aba aberta é carga pesada e redundante — `delivery:push` e `installFocusRevalidation` já disparam reload. O intervalo `1_000` é literal mágico, inconsistente com `StoreDriversView` (`15_000`).
- **Sugestão:** subir o intervalo para 10–15s como *rede de segurança* atrás do push, e sourcear de uma constante compartilhada (`@delivery/shared`).

---

## LOW

### L1 — TTL `10*60_000` e cooldown `60_000` de auth redefinidos em 6 services
- **Local:** `registration.service.ts:33-35`, `admin-bootstrap.service.ts:13-14`, `store-provisioning.service.ts:12-13`, `auth-ticket.service.ts:13`, `password-recovery.service.ts:27`, `auth-challenge.service.ts:7`.
- **Sugestão:** centralizar as constantes de timing de auth num módulo único e importar.

### L2 — Jitter de retry `0.1` literal em 5 sites, e `Math.random()*0.25` em 1
- **Local:** `payments/checkout.service.ts:159,222,260`, `webhook-inbox.service.ts:159`, `reconciliation.service.ts:108` vs `operation.service.ts:163`.
- **Por que é ruim:** magic number duplicado e estratégia de jitter inconsistente (fixo vs aleatório) para o mesmo mecanismo.
- **Sugestão:** `DEFAULT_RETRY_JITTER` em `retry.ts` e decidir por uma estratégia única.

### L3 — Lease de 5 min inline `new Date(now.getTime() + 5*60_000)`
- **Local:** `payments/webhook-inbox.service.ts:110`, `payments/reconciliation.service.ts:100`.
- **Por que é ruim:** a correção de `recoverLeases` depende desse valor ser consistente; literal enterrado deixa o contrato lease/recuperação implícito.
- **Sugestão:** nomear `WEBHOOK_LEASE_MS` junto às demais constantes de pagamento.

### L4 — Domínio de fallback de e-mail do pagador hardcoded
- **Local:** `apps/api/src/lib/payer-email.ts:12` (`@pedidos.delivo.app`).
- **Sugestão:** sourcear o domínio de env/config, junto de `PUBLIC_WEB_URL`.

### L5 — `wa.me` + código de país `55` hardcoded em 3 lugares
- **Local:** `apps/web/src/views/OrderTrackingView.vue:190`, `StoreOrdersView.vue:381,543`.
- **Sugestão:** helper `whatsappUrl(phone)` com o país como constante/config.

### L6 — Janela de turno `60*60_000` inline
- **Local:** `apps/web/src/views/store/StoreDriversView.vue:142`.
- **Sugestão:** nomear (`SHIFT_MS`) ou sourcear de config compartilhada.

### L7 — Batch de sweep `100` como literal repetido
- **Local:** `apps/api/src/services/order-status.service.ts:56-57` (default e cap).
- **Sugestão:** `MAX_ACCEPTANCE_SWEEP_BATCH = 100` para ambos.

### L8 — Regex de UUID RFC-4122 inline dentro de um ternário
- **Local:** `apps/api/src/payments/webhook-inbox.service.ts:146`.
- **Sugestão:** extrair `isUuid(value)` (ou constante compartilhada).

### L9 — Double-cast `PROPOSABLE as unknown as (...)[]`
- **Local:** `apps/api/src/services/amendment.service.ts:171,203`.
- **Por que é ruim:** `as unknown as` desliga o type-check; se `PROPOSABLE` divergir da união literal, o mismatch fica escondido.
- **Sugestão:** derivar o array com `as const` para o `inArray` aceitar sem cast.

### L10 — `@ts-expect-error` no SDK do Mercado Pago (global sem tipo)
- **Local:** `apps/web/src/lib/mp-brick.ts:20-21`.
- **Sugestão:** `declare global { interface Window { MercadoPago: ... } }` ambiental em vez de suprimir.

### L11 — `onError` do Payment Brick só faz `console.error`
- **Local:** `apps/web/src/lib/mp-brick.ts:29`.
- **Por que é ruim:** erros do formulário de cartão são engolidos; usuário não recebe feedback de falha na configuração do pagamento.
- **Sugestão:** propagar via callback/ref para a view de checkout exibir mensagem.

### L12 — Placeholder de Hyperdrive + ausência de `env.production` no `wrangler.jsonc`
- **Local:** `apps/api/wrangler.jsonc:32` (`id` = `"0000…0"`, comentário "substituir… Task 9"); não há bloco `env.production` apesar de `APP_ENV` suportar `'production'`.
- **Por que é ruim:** inerte em dev (usa `localConnectionString`), mas um `wrangler deploy` sem `--env staging` ligaria o id zerado; a falta do env de produção é um footgun latente.
- **Sugestão:** adicionar `env.production` real (ou remover o placeholder) para nenhum ambiente subir com o id zerado.

### Extras de baixo impacto observados
- **`.env.development` versionado** (`apps/web`, `apps/driver`) — force-add além do `.gitignore` `.env*`. Valores são públicos hoje, mas convém `.env.development.example` + arquivo real ignorado, consistente com o `.env.example` existente.
- **`beep()`/`AudioContext`** recriado por evento (`apps/web/.../StoreOrdersView.vue:88-103`; duplicado em `apps/driver` view+`push.ts`) — reusar um `AudioContext` único/lazy e extrair `playAlertBeep()`.
- **Desativação de push devices em laço sequencial dentro de transação** (`apps/api/src/push/device.service.ts:70,151`) — N+1 leve; agrupar num `UPDATE … WHERE id IN (…)`.
- **DTOs de resposta inline por view** (web) — definir uma vez em `@delivery/shared` e importar, para não divergirem do backend.
- **Cast do evento de push** `(event as CustomEvent<{ topic?: string }>)` repetido em 4 views do driver — helper tipado `onDeliveryPush(cb)` / tipo exportado.

---

## Recomendação de ordem de ataque

1. **H1** (segurança — token em `localStorage`): maior risco, ação de arquitetura.
2. **M4/M7/M8** (observabilidade): baratos e destravam diagnóstico em produção.
3. **M1/M2/M3/M5/M6/M9** (duplicação): consolidar em `packages/shared`/helpers reduz superfície de bug de forma composta.
4. **M10** (polling): alívio de carga imediato.
5. **L1–L12**: limpeza incremental de constantes/config quando tocar os arquivos.
