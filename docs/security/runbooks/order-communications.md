# Runbook — comunicação por pedido

## Escopo

Smoke de `FLOW-COMMS-01`: canais separados Customer–Store, Customer–Driver e
Store–Driver; escalada para ADMIN; unread; Push genérico; revogação por troca de
Driver; retenção. Nunca registrar texto das mensagens, PII, tokens ou IDs de device
na evidência.

## Preparação local

1. Use banco descartável migrado do zero e o seed de demonstração.
2. Inicie API, Web, Driver e cron em terminais separados.
3. Entre em sessões/navegadores separados como Customer, Store, Driver A, Driver B
   e ADMIN. Ative Push; para testar fallback, negue Push em uma sessão separada.
4. Crie pedido novo. Pedido `AWAITING_PAYMENT` não deve mostrar conversa. Após
   liberação para `PENDING`, Customer–Store deve aparecer.

## Smoke dos participantes

1. Envie texto em Customer–Store; confirme texto literal/inativo, badge unread no
   Store e remoção do badge após abrir em aba visível.
2. Atribua Driver A. Confirme canais Customer–Driver e Store–Driver, mensagens e
   Push genérico sem conteúdo.
3. Mantenha aba oculta: Push não marca leitura. Retorne foco e confirme refetch +
   leitura. Com Push indisponível, confirme fallback adaptativo existente.
4. Libere Driver A e atribua Driver B. Driver A perde acesso; Driver B não vê
   histórico anterior; Push antigo não restaura acesso.
5. Termine pedido. Canais ficam somente leitura. Driver final mantém histórico e
   pode escalar por 30 dias. Em devolução pendente, somente Store–Driver continua
   gravável até confirmação.

## Smoke do suporte

1. Participante abre atendimento com descrição de 10–1.000 code points.
2. ADMIN recebe evento genérico, abre `/admin/atendimentos`, lê e responde.
3. Outro ADMIN não deve acessar canal por `orderId`; acesso ocorre somente pelo ID
   da escalada aberta.
4. Encerre com resolution code e nota interna. Participantes recebem refresh
   silencioso, não veem nota interna, e acesso normal do ADMIN ao conteúdo termina.
5. Reenvie mesma chave/idempotency com mesmo corpo: mesmo resultado. Corpo diferente:
   `409`. Exceda limite controladamente: `429` com `Retry-After`.

## Negativos obrigatórios

- Customer/Store/Driver de outro tenant recebem `404` uniforme.
- HTML, event attributes e URLs aparecem como texto, sem elemento ativo/link.
- Nenhuma operação de chat altera status do pedido, pagamento, cancelamento,
  despacho, devolução ou compensação.
- Push/logs não contêm mensagem, descrição, nota interna, nome, endereço ou contato.

## Retenção

Use relógio injetado/teste automatizado; nunca altere relógio de staging. Prove:
conteúdo permanece no dia 89; é purgado no dia 90 após o maior marco entre terminal
e fechamento; canal ativo/escalada aberta não é purgado; metadata mínima permanece;
repetição do cron é idempotente. A API deve ocultar logicamente o conteúdo no instante
exato do vencimento mesmo se o cron ainda não tiver apagado os bytes, e Push atrasado
para Driver retido deve ser descartado no mesmo limite.

## Evidência sanitizada

```text
date_utc:
source_commit:
participant_channels: PASS|FAIL
driver_reassignment_isolation: PASS|FAIL
terminal_and_return_rules: PASS|FAIL
unread_and_visibility: PASS|FAIL
push_and_fallback: PASS|FAIL
admin_escalation_and_close: PASS|FAIL
rate_limit_and_idempotency: PASS|FAIL
cross_tenant_denial: PASS|FAIL
retention: PASS|FAIL
notes_without_message_content_or_pii:
```
