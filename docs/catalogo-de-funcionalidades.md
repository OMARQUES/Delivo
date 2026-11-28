# Catálogo de funcionalidades do Delivery

**Atualizado em:** 23 de julho de 2026

**Público:** pessoas de produto, operação, atendimento, parceiros e demais leitores
sem formação em desenvolvimento.

## Como ler este documento

Este é o catálogo geral do produto: reúne o que já funciona, o que existe apenas em
parte, o que já tem uma tarefa definida e o que ainda é somente uma possibilidade.

Os estados usados abaixo são:

| Estado | Significado |
| --- | --- |
| ✅ **Implementada** | A funcionalidade existe no sistema e possui evidência de funcionamento. |
| 🟡 **Parcial** | Uma parte relevante já existe, mas ainda falta trabalho, validação ou liberação. |
| 📋 **Planejada** | Já existe uma tarefa suficientemente definida, mas a implementação ainda não começou. |
| 🧭 **Aguardando decisão** | A ideia está registrada, mas depende de decisões de produto, negócio, jurídico ou fornecedor. |
| ⛔ **Bloqueada** | Não pode ser concluída agora por uma dependência externa. |
| 💡 **Possibilidade** | É uma evolução considerada para o futuro, ainda sem compromisso de execução. |
| 🕰️ **Substituída** | A proposta antiga não será seguida porque outra decisão tomou seu lugar. |

> **Importante:** “implementada” significa que a funcionalidade existe no código e
> passou pelas verificações registradas. Isso não significa, por si só, que ela já
> esteja liberada em produção. O ambiente público atual ainda é de testes e a
> produção continua pendente.

Os códigos entre parênteses, como `ORD-CAN-01`, servem apenas para localizar a
tarefa correspondente. Para o estado oficial e os detalhes de execução, a fonte de
verdade continua sendo o arquivo [`tasks.md`](tasks.md).

## Visão geral atual

O sistema já possui um fluxo completo de delivery: o Cliente encontra uma Loja,
monta o pedido, escolhe entrega ou retirada e paga; a Loja recebe e prepara; um
Entregador pode aceitar, coletar e entregar; e a Administração acompanha cadastros,
financeiro, devoluções, suporte e incidentes.

Também já existem recursos mais avançados, como entregadores próprios, turnos,
pacotes com várias entregas, alterações de pedido, cancelamentos com prazos,
notificações, confirmação segura de coleta e recebimento, devoluções com evidências
privadas e conversas ligadas ao pedido.

As principais frentes ainda incompletas são: validação total do ambiente público de
testes, preparação da produção, localização do Entregador em tempo real, onboarding
documental de Entregadores, pagamentos administrados pela plataforma no momento da
entrega e conclusão das validações dos novos fluxos de incidentes.

---

## 1. Funcionalidades para o Cliente

### Descoberta de Lojas e produtos

| Funcionalidade | Breve descrição | Estado |
| --- | --- | --- |
| Lista de Lojas da cidade | Exibe as Lojas disponíveis, indicando se estão abertas ou fechadas, o pedido mínimo e o prazo estimado. | ✅ Implementada |
| Filtro por tipo de Loja | Permite filtrar pizzarias, lanchonetes, mercados, farmácias e outras categorias. | ✅ Implementada |
| Busca por nome da Loja | Ajuda o Cliente a encontrar rapidamente uma Loja específica. | ✅ Implementada |
| Lojas abertas primeiro | Prioriza na tela as Lojas que podem receber pedidos naquele momento. | ✅ Implementada |
| Link direto para cada Loja | Cada Loja possui um endereço curto próprio, adequado para divulgação em redes sociais e mensagens. | ✅ Implementada |
| Busca de produtos em todas as Lojas | O Cliente pode procurar um produto e ver em quais Lojas ele está disponível. | ✅ Implementada |
| Busca dentro do cardápio | Filtra rapidamente os itens de um cardápio grande. | ✅ Implementada |
| Cardápio visível com a Loja fechada | O catálogo continua disponível para consulta, mas o pedido é bloqueado quando a Loja não pode atender. | ✅ Implementada |
| Fotos de Loja e produtos | Exibe logotipo e fotos tratadas pelo sistema antes da publicação. | ✅ Implementada |
| Informações de prazo e pedido mínimo | Mostra estimativa de entrega e valor mínimo antes de o Cliente iniciar o pedido. | ✅ Implementada |

### Carrinho, endereço e checkout

| Funcionalidade | Breve descrição | Estado |
| --- | --- | --- |
| Carrinho de compras | Reúne produtos, quantidades e escolhas antes da confirmação. | ✅ Implementada |
| Variações de produto | Permite escolher tamanho, modelo ou outra variação obrigatória. | ✅ Implementada |
| Adicionais | Permite incluir opções extras, com limites mínimos e máximos definidos pela Loja. | ✅ Implementada |
| Produtos meio a meio | Permite combinar sabores, inclusive com preços diferentes por tamanho; vale o sabor de maior preço. | ✅ Implementada |
| Observação por item | O Cliente pode informar algo específico, como “sem cebola”. | ✅ Implementada |
| Observação geral do pedido | Permite enviar uma orientação que vale para todo o pedido. | ✅ Implementada |
| Entrega ou retirada no balcão | O Cliente escolhe receber no endereço ou buscar na Loja. | ✅ Implementada |
| Endereços salvos | Permite cadastrar mais de um endereço com nome, referência e localização no mapa. | ✅ Implementada |
| Pino no mapa | O Cliente posiciona o local exato para reduzir erros de endereço. | ✅ Implementada |
| Cálculo de frete | Calcula taxa fixa ou por distância, conforme a configuração da Loja. | ✅ Implementada |
| Limite de distância | Impede entrega fora do raio atendido pela Loja, mantendo a possibilidade de retirada. | ✅ Implementada |
| Conferência final do pedido | Antes de criar o pedido, o sistema confere novamente preços, disponibilidade, horário, pedido mínimo e endereço atendido. | ✅ Implementada |
| Proteção contra pedido duplicado | Dois cliques ou uma repetição de conexão não criam dois pedidos iguais. | ✅ Implementada |
| CPF/CNPJ para a nota | O Cliente pode informar opcionalmente o documento que a Loja usará na emissão da nota. | ✅ Implementada |
| Telefone opcional para contato | O Cliente pode adicionar um telefone durante a compra, mas o cadastro não depende dele. | ✅ Implementada |

### Pagamento e acompanhamento

| Funcionalidade | Breve descrição | Estado |
| --- | --- | --- |
| Pix online | Gera o pagamento do pedido e acompanha sua aprovação. | ✅ Implementada |
| Cartão de crédito online | Permite pagar com cartão quando o serviço de pagamento está configurado. | ✅ Implementada |
| Dinheiro na entrega | Registra pagamento em dinheiro e o valor para troco. É o modelo atual, que deverá ser substituído pela gestão financeira completa na entrega. | ✅ Implementada |
| Maquininha na entrega | Registra a escolha de pagamento na maquininha da Loja. É o modelo atual, também sujeito à futura substituição. | ✅ Implementada |
| Estado “aguardando pagamento” | Pedidos online só aparecem para a Loja após confirmação do pagamento. | ✅ Implementada |
| Acompanhamento do Pix | Exibe código, imagem e prazo do Pix, além do estado de processamento. | ✅ Implementada |
| Histórico de pedidos | Lista pedidos em andamento e concluídos, com data, modalidade e valor. | ✅ Implementada |
| Rastreamento por etapas | Mostra a situação atual, itens, valores e histórico de mudanças do pedido. | ✅ Implementada |
| Atualização automática da tela | Notificações, retorno à aba e uma consulta de segurança mantêm os dados atualizados. | 🟡 Parcial — a estratégia está implementada, mas a validação final de desempenho no ambiente público ainda está pendente (`PERF-REALTIME-02`) |
| Localização e previsão do Entregador | Mostrará no mapa a posição atual, o tempo estimado e a rota da entrega. | 💡 Possibilidade registrada (`DSP-LIVE-02`) |

### Alterações, cancelamentos e recebimento

| Funcionalidade | Breve descrição | Estado |
| --- | --- | --- |
| Proposta de alteração do pedido | A Loja pode propor redução ou mudança quando um item fica indisponível; o Cliente aprova ou recusa. | ✅ Implementada |
| Estorno parcial após alteração | Quando uma alteração reduz o valor de um pedido online, a diferença é devolvida com segurança. | ✅ Implementada |
| Prazo para responder alteração | Propostas não respondidas expiram automaticamente. | ✅ Implementada |
| Cancelamento rápido | O Cliente cancela diretamente enquanto o pedido ainda não entrou em preparo. | ✅ Implementada (`ORD-CAN-01`) |
| Solicitação de cancelamento à Loja | Durante preparo e etapas seguintes, a Loja pode precisar aprovar o cancelamento. | ✅ Implementada (`ORD-CAN-01`) |
| Cancelamento direto por atraso | Depois do prazo de atraso, o Cliente volta a poder cancelar diretamente, inclusive durante a entrega. | ✅ Implementada (`ORD-CAN-01`) |
| Aviso especial durante entrega | Antes de cancelar um pedido que já saiu para entrega, o sistema explica as consequências sem impedir a escolha. | ✅ Implementada (`NOT-CAN-01`) |
| Cancelamento automático sem aceite da Loja | Pedidos não aceitos dentro do prazo são encerrados com segurança. | ✅ Implementada (`ORD-CAN-01`) |
| Estorno após cancelamento | Pagamentos aprovados são devolvidos mesmo quando a aprovação e o cancelamento acontecem quase juntos. | ✅ Implementada (`ORD-CAN-01`) |
| Código de recebimento | Um código de seis dígitos confirma que o pedido chegou à pessoa correta. | ✅ Implementada (`ORDER-HANDOFF-02`) |
| Código fixo ou diferente por pedido | O Cliente escolhe entre manter um código pessoal ou receber um código novo em cada pedido. | ✅ Implementada (`ORDER-HANDOFF-02`) |
| Troca do código fixo | O Cliente pode gerar um novo código, invalidando imediatamente o anterior. | ✅ Implementada (`ORDER-HANDOFF-02`) |
| Autoconfirmação assistida | Após uma tentativa errada de código, o próprio Cliente pode confirmar o recebimento. | ✅ Implementada (`ORDER-HANDOFF-02`) |
| Autoconfirmação por proximidade | A confirmação também poderá ser liberada quando houver proximidade comprovada do Entregador. | 💡 Possibilidade registrada junto de `DSP-LIVE-02` |

### Problemas, correções e conveniência

| Funcionalidade | Breve descrição | Estado |
| --- | --- | --- |
| Reclamação por item ausente, errado ou avariado | O Cliente escolhe os itens afetados e solicita reembolso ou reentrega. | 🟡 Parcial — implementada no código, mas o fluxo completo ainda aguarda validação manual (`OPS-EXCEPTIONS-01`) |
| Fotos privadas em reclamações | O Cliente pode anexar imagens que ficam disponíveis somente às pessoas autorizadas. | 🟡 Parcial (`OPS-EXCEPTIONS-01`) |
| Contestação e análise da Administração | Quando Cliente e Loja não concordam, o caso pode seguir para decisão da plataforma. | 🟡 Parcial (`OPS-EXCEPTIONS-01`) |
| Reentrega sem novo pedido | A Loja pode enviar somente os itens corrigidos, sem cobrar novamente o Cliente. | 🟡 Parcial (`OPS-EXCEPTIONS-01`) |
| Novo endereço para uma reentrega | O Cliente pode indicar outro endereço válido para a correção. | 🟡 Parcial (`OPS-EXCEPTIONS-01`) |
| Troca de endereço em pedido atrasado | Em vez de cancelar, o Cliente pode propor um novo destino enquanto o pedido ainda está ativo. | 🟡 Parcial (`OPS-EXCEPTIONS-01`) |
| Pedido agendado | Permitirá escolher uma faixa futura de entrega ou retirada. | 💡 Possibilidade registrada (`ORDER-FLEX-01`) |
| Repetir pedido | Recriará um pedido anterior usando preços e disponibilidade atuais. | 💡 Possibilidade registrada (`CX-CONVENIENCE-01`) |
| Lojas e itens favoritos | Permitirá guardar atalhos para compras frequentes. | 💡 Possibilidade registrada (`CX-CONVENIENCE-01`) |
| Preferências de entrega | Permitirá salvar instruções e preferência por entrega sem contato. | 💡 Possibilidade registrada (`CX-CONVENIENCE-01`) |
| Gorjeta ao Entregador | Poderá ser incluída com regras claras de repasse e estorno. | 💡 Possibilidade registrada (`CX-CONVENIENCE-01`) |
| Comprovante para download | Permitirá baixar um resumo fiel do pedido. | 💡 Possibilidade registrada (`CX-CONVENIENCE-01`) |
| Avaliações de Loja e Entregador | Permitirá avaliar uma entrega concluída, com moderação e direito de contestação. | 💡 Possibilidade registrada (`QUALITY-TRUST-01`) |
| Pedido em grupo e divisão de pagamento | Permitirá carrinho compartilhado, participantes e pagamento dividido. | 💡 Possibilidade avançada (`ORDER-GROUP-01`) |

---

## 2. Funcionalidades para a Loja

### Cadastro, perfil e disponibilidade

| Funcionalidade | Breve descrição | Estado |
| --- | --- | --- |
| Cadastro de Loja pela Administração | A plataforma cria a Loja e convida o responsável a ativar a própria conta. | ✅ Implementada |
| Perfil público da Loja | Mantém nome, categoria, endereço, telefone, logotipo e link próprio. | ✅ Implementada |
| Horários semanais | A Loja informa em quais dias e horários recebe pedidos. | ✅ Implementada |
| Pausar e retomar pedidos | Um controle rápido interrompe novas compras sem esconder o cardápio. | ✅ Implementada |
| Prazo estimado | A Loja informa a faixa prevista de entrega e retirada. | ✅ Implementada |
| Pedido mínimo | Define um valor mínimo de produtos, sem contar o frete. | ✅ Implementada |
| Configuração de frete | Permite taxa fixa ou cálculo por distância, com valor mínimo, preço por quilômetro e raio máximo. | ✅ Implementada |
| Chave Pix para repasse | A Loja registra a chave usada nos pagamentos operacionais da plataforma. | ✅ Implementada |
| Capacidade e modo ocupado | Permitirá prazo por pedido, aviso de atraso, fechamento temporário, horários especiais e recuperação automática. | 💡 Possibilidade registrada (`STORE-CAPACITY-02`) |
| Contas individuais para a equipe | Permitirá convidar funcionários com permissões próprias e trocar de unidade sem compartilhar a senha da Loja. | 💡 Possibilidade registrada (`ACCOUNT-ACCESS-01`) |
| Cadastro autônomo de novas Lojas | Permitiria que uma Loja se cadastrasse sem criação prévia pela Administração. | 💡 Possibilidade sem tarefa ativa |

### Cardápio

| Funcionalidade | Breve descrição | Estado |
| --- | --- | --- |
| Categorias de produtos | Cria, renomeia, exclui e ordena seções do cardápio. | ✅ Implementada |
| Cadastro de produtos | Mantém nome, descrição, preço, foto e disponibilidade. | ✅ Implementada |
| Ordenação manual | Controla a ordem de categorias e produtos na vitrine. | ✅ Implementada |
| Variações, adicionais e sabores | Configura grupos de escolha, limites e preços, inclusive meio a meio. | ✅ Implementada |
| Preço por tamanho e sabor | Permite uma tabela de valores para combinações específicas. | ✅ Implementada |
| Pausa rápida de produto ou opção | Interrompe a venda sem apagar o cadastro. | ✅ Implementada |
| Reajuste rápido de preço | Atualiza preço de produto ou opção sem reconstruir todo o cardápio. | ✅ Implementada |
| Importação de catálogo por CSV | A Administração pode importar categorias, produtos e preços em lote; opções complexas continuam sendo ajustadas manualmente. | ✅ Implementada |
| Contagem de estoque | Permitirá controlar quantidades, além do atual disponível/indisponível. | 💡 Possibilidade sem tarefa ativa |

### Pedidos e operação diária

| Funcionalidade | Breve descrição | Estado |
| --- | --- | --- |
| Fila de pedidos por etapa | Organiza pedidos novos, aceitos, em preparo, prontos, em entrega e finalizados. | ✅ Implementada |
| Avanço controlado de etapas | A Loja só consegue fazer mudanças compatíveis com o momento do pedido. | ✅ Implementada |
| Aviso de primeiro pedido | Sinaliza Clientes novos para apoiar a prevenção de trotes. | ✅ Implementada |
| Detalhes e impressão do pedido | Mostra itens, escolhas, documento para nota e uma versão imprimível pelo navegador. | ✅ Implementada |
| Aprovar ou negar cancelamento | A Loja decide solicitações que dependem de sua aprovação. | ✅ Implementada |
| Propor alteração | Permite reduzir itens e enviar a proposta ao Cliente. | ✅ Implementada |
| Solicitar Entregador antecipadamente | A Loja pode buscar um Entregador antes de o pedido ficar pronto. | ✅ Implementada |
| Escolher tipo de despacho | Permite enviar ao grupo geral, aos Entregadores próprios ou a uma pessoa específica. | ✅ Implementada |
| Retirar chamado de Entregador | Cancela a busca antes da coleta sem cancelar o pedido comercial. | ✅ Implementada |
| Entrega pela própria Loja | A Loja pode assumir a entrega sem usar o grupo geral. | ✅ Implementada |
| Confirmação de retirada pelo Cliente | Para pedidos de retirada, a Loja informa o código do Cliente antes de concluir. | ✅ Implementada (`ORDER-HANDOFF-02`) |
| Confirmação da coleta pelo Entregador | A Loja escolhe entre PIN e confirmação, QR Code ou, quando permitido, coleta sem confirmação. | ✅ Implementada (`ORDER-HANDOFF-02`) |
| Preferência de confirmação | A Loja altera seu modo padrão sem modificar coletas que já foram atribuídas. | ✅ Implementada (`ORDER-HANDOFF-02`) |
| Aceite automático de pedidos | Permitiria aceitar automaticamente pedidos que cumpram regras definidas. | 💡 Possibilidade sem tarefa ativa |

### Pacotes de entrega

| Funcionalidade | Breve descrição | Estado |
| --- | --- | --- |
| Agrupar pedidos em um pacote | A Loja combina vários pedidos prontos para uma única coleta e vários destinos. | ✅ Implementada |
| Ofertar pacote ao grupo geral | Um Entregador aceita o conjunto de entregas. | ✅ Implementada |
| Direcionar pacote | O pacote também pode ir para Entregadores próprios ou uma pessoa específica. | ✅ Implementada |
| Coleta única com PIN ou QR | A confirmação da Loja vale de forma segura para todos os pedidos do pacote. | ✅ Implementada (`ORDER-HANDOFF-02`) |
| Cancelamento seguro dentro do pacote | Um pedido pode ser cancelado sem corromper as demais entregas do conjunto. | ✅ Implementada (`ORD-CAN-01`) |
| Coleta parcial do pacote | Permitiria retirar apenas os pedidos já prontos. Hoje todos precisam estar prontos. | 💡 Possibilidade sem tarefa ativa |

### Entregadores próprios, escalas e vagas

| Funcionalidade | Breve descrição | Estado |
| --- | --- | --- |
| Convite para Entregador próprio | A Loja convida uma pessoa já aprovada na plataforma. | ✅ Implementada |
| Aceite do vínculo | O Entregador confirma os termos antes de trabalhar para a Loja. | ✅ Implementada |
| Agenda semanal ou por datas | Define dias, horários, diária e extra por entrega. | ✅ Implementada |
| Múltiplos vínculos | Um Entregador pode trabalhar com mais de uma Loja, desde que não haja conflito. | ✅ Implementada |
| Início de turno por proximidade e horário | O turno só começa dentro da janela prevista e próximo à Loja. | ✅ Implementada |
| Autorização de atraso | A Loja pode autorizar excepcionalmente um início fora da janela normal. | ✅ Implementada |
| Reajuste de termos | Mudanças de horário e valores dependem da concordância do Entregador. | ✅ Implementada |
| Reajuste durante o turno | Pode valer para próximas entregas e, opcionalmente, corrigir entregas já feitas. | ✅ Implementada |
| Aprovação da diária | A Loja aprova ou recusa a diária; sem decisão, existe aprovação automática depois do prazo. | ✅ Implementada |
| Reativação de turno | Permite retomar por um período curto sem gerar uma segunda diária. | ✅ Implementada |
| Publicação de vagas | A Loja anuncia uma ou várias vagas semanais ou em datas específicas. | ✅ Implementada |
| Aceite de vaga sem conflito | O sistema impede que a mesma pessoa aceite horários incompatíveis. | ✅ Implementada |
| Alerta de nova vaga | Entregadores elegíveis recebem notificação quando uma vaga é publicada. | ✅ Implementada (`NOT-PUSH-COR-03`) |
| Escala com valores diferentes por dia | Permitirá horários e remunerações distintos em cada item da agenda. | 💡 Possibilidade sem tarefa ativa |

### Financeiro e integrações da Loja

| Funcionalidade | Breve descrição | Estado |
| --- | --- | --- |
| Extrato da Loja | Mostra lançamentos financeiros relacionados a pedidos e operação. | ✅ Implementada |
| Faturas de comissão | Exibe valores devidos à plataforma e seu estado. | ✅ Implementada |
| Repasses para a Loja | Exibe lotes de pagamento e histórico. | ✅ Implementada |
| Comissão por Loja | A Administração define a porcentagem aplicável a cada estabelecimento. | ✅ Implementada |
| Destino de repasse com verificação reforçada | Permitirá alterar conta de pagamento com confirmação de segurança e histórico. | 💡 Possibilidade registrada (`FINANCE-SELF-SERVICE-01`) |
| Extrato para download | Permitirá baixar demonstrativos por período, conciliados com os lançamentos. | 💡 Possibilidade registrada (`FINANCE-SELF-SERVICE-01`) |
| Impressão térmica e cozinha | Poderá oferecer ticket próprio, painel de cozinha e integração com impressoras. | 💡 Possibilidade registrada (`STORE-INTEGRATIONS-01`) |
| Integração com sistema de caixa ou estoque | Poderá sincronizar pedidos e disponibilidade com um sistema usado pela Loja. | 💡 Possibilidade registrada (`STORE-INTEGRATIONS-01`) |
| Pedido vendido fora da plataforma | A Loja poderá contratar apenas a entrega para vendas feitas por telefone, WhatsApp, balcão ou site próprio. | 💡 Possibilidade registrada (`DELIVERY-ONDEMAND-01`) |

---

## 3. Funcionalidades para o Entregador

### Conta, aprovação e disponibilidade

| Funcionalidade | Breve descrição | Estado |
| --- | --- | --- |
| Cadastro de Entregador | Cria a conta com nome, telefone, e-mail e senha. | ✅ Implementada |
| Verificação de e-mail | Confirma que o endereço de e-mail pertence à pessoa cadastrada. | ✅ Implementada |
| Aprovação pela Administração | A pessoa só recebe trabalho depois de ser aprovada. | ✅ Implementada |
| Disponível ou indisponível | O Entregador escolhe se quer receber novas oportunidades do grupo geral. | ✅ Implementada |
| Perfil e chave Pix | Mantém dados básicos e a chave usada nos repasses. | ✅ Implementada |
| Veículo, documentos e validade | Permitirá cadastrar veículo, documentos, vencimentos, análise, reprovação, renovação e suspensão. | 💡 Possibilidade registrada (`DRIVER-ONBOARD-01`) |

### Ofertas, coleta e entrega

| Funcionalidade | Breve descrição | Estado |
| --- | --- | --- |
| Lista de entregas disponíveis | Mostra pedidos, pacotes, reentregas e resgates compatíveis. | ✅ Implementada |
| Privacidade antes do aceite | O endereço do Cliente só é liberado depois que o Entregador assume o trabalho. | ✅ Implementada |
| Primeiro aceite válido | Quando duas pessoas tentam aceitar a mesma entrega, somente uma consegue. | ✅ Implementada |
| Aceite de várias entregas | O Entregador pode trabalhar com múltiplos pedidos e destinos ao mesmo tempo. | ✅ Implementada |
| Entregas agrupadas por coleta e destino | Organiza o que deve ser buscado e entregue. | ✅ Implementada |
| Abrir rota no Waze ou mapa | Fornece atalho para navegar até Loja, Cliente ou ponto de resgate. | ✅ Implementada |
| Informar chegada à Loja | Registra a chegada com localização para os fluxos que exigem comprovação. | ✅ Implementada |
| Confirmar coleta | Usa coleta simples, PIN conferido pela Loja ou leitura de QR Code. | ✅ Implementada (`ORDER-HANDOFF-02`) |
| Liberar antes da coleta | Devolve o pedido ao processo de busca quando o Entregador ainda não tem a mercadoria. | ✅ Implementada |
| Finalizar com código do Cliente | A entrega só é concluída com o código correto ou outro meio autorizado. | ✅ Implementada (`ORDER-HANDOFF-02`) |
| Entrega de pacote | Uma coleta pode alimentar várias entregas individuais. | ✅ Implementada |
| Recusar direcionamento específico | A recusa avisa a Loja e não muda automaticamente o público da oferta. | ✅ Implementada |
| Otimização automática de rota | Poderá sugerir a melhor sequência de coletas e destinos. Hoje a ordem é decisão do Entregador. | 💡 Possibilidade sem tarefa ativa |

### Turnos, vagas e ganhos

| Funcionalidade | Breve descrição | Estado |
| --- | --- | --- |
| Minhas Lojas | Mostra convites, vínculos, agenda e termos de trabalho. | ✅ Implementada |
| Aceitar ou recusar termos | Nenhuma mudança relevante de escala ou remuneração entra em vigor sem resposta. | ✅ Implementada |
| Iniciar e encerrar turno | Controla o período de trabalho para uma Loja. | ✅ Implementada |
| Trabalhar somente para a Loja do turno | Durante um turno fechado, o Entregador recebe apenas trabalhos daquela Loja. | ✅ Implementada |
| Aceitar ou dispensar vagas | Permite entrar em uma escala anunciada pela Loja. | ✅ Implementada |
| Ganhos e repasses | Exibe créditos, lotes de pagamento e histórico. | ✅ Implementada |
| Detalhe sanitizado do ganho | Mostra itens e lançamentos sem revelar dados desnecessários do Cliente. | ✅ Implementada |
| Diária e extra por entrega | Calcula remuneração de turno e ajustes acordados. | ✅ Implementada |

### Devolução, falha e segurança

| Funcionalidade | Breve descrição | Estado |
| --- | --- | --- |
| Declarar devolução à Loja | O Entregador informa que retornou com a mercadoria. | ✅ Implementada |
| Fotos de devolução | Permite anexar até duas evidências privadas. | ✅ Implementada (`SEC-MEDIA-01`) |
| Confirmação pela Loja ou Administração | O pagamento de devolução só é liberado após confirmação autorizada. | ✅ Implementada |
| Compensação por chegada sem coleta | No grupo geral, paga metade do frete quando a chegada foi comprovada; turno próprio não recebe essa parcela. | ✅ Implementada (`DSP-RET-01`) |
| Compensação por rota de devolução | Após coleta, remunera conforme o tipo de vínculo e debita a Loja, nunca a plataforma. | ✅ Implementada (`DSP-RET-01`) |
| Bônus configurável de devolução | A Administração define a porcentagem adicional para o grupo geral. | ✅ Implementada (`DSP-RET-01`) |
| Cliente ausente ou endereço errado | Abre uma ocorrência com chegada comprovada, prazo de contato e retorno quando necessário. | 🟡 Parcial (`OPS-EXCEPTIONS-01`) |
| Pagamento recusado na porta | Registra a recusa no modelo atual de dinheiro/maquininha, com devolução da mercadoria. | 🟡 Parcial (`OPS-EXCEPTIONS-01`) |
| Entregador não pode continuar | Permite devolver à Loja ou solicitar resgate da carga por outra pessoa. | 🟡 Parcial (`OPS-EXCEPTIONS-01`) |
| Resgate entre Entregadores | Usa ponto privado, proximidade e código ou QR para transferir a responsabilidade pela carga. | 🟡 Parcial (`OPS-EXCEPTIONS-01`) |
| Carga avariada | Permite registrar categoria, observação e fotos privadas para decisão da Loja ou Administração. | 🟡 Parcial (`OPS-EXCEPTIONS-01`) |
| Local inseguro | Permite interromper o trabalho imediatamente, sem obrigar aproximação ou fotografia do risco. | 🟡 Parcial (`OPS-EXCEPTIONS-01`) |
| Ajuda/SOS e funcionamento com internet ruim | Permitirá pedir ajuda, consultar a entrega atual sem conexão e sincronizar ações de forma segura. | 💡 Possibilidade registrada (`DRIVER-SAFETY-OFFLINE-01`) |
| Política de responsabilidade financeira | Poderá transformar uma decisão comprovada de responsabilidade em recuperação financeira, com contrato, recurso e limite. | 💡 Possibilidade registrada (`FIN-DRIVER-LIABILITY-01`) |

---

## 4. Funcionalidades para a Administração

| Funcionalidade | Breve descrição | Estado |
| --- | --- | --- |
| Cadastro e gestão de Lojas | Cria Lojas e responsáveis, define comissão, modo de coleta e estado da operação. | ✅ Implementada |
| Aprovação e bloqueio de Entregadores | Ativa ou bloqueia contas conforme a análise operacional. | ✅ Implementada |
| Importação de cardápio por CSV | Carrega em lote categorias, nomes, descrições e preços. | ✅ Implementada |
| Fechamento financeiro por período | Consolida lançamentos em faturas e repasses. | ✅ Implementada |
| Marcar fatura ou repasse como pago | Registra o andamento dos pagamentos da Loja e do Entregador. | ✅ Implementada |
| Gestão de devoluções | Lista devoluções pendentes, mostra evidências autorizadas e confirma o retorno. | ✅ Implementada |
| Configurações globais | Controla prazos de aceite, atraso, incidentes e mudança de endereço, além do bônus de devolução. | ✅ Implementada |
| Exigência global de confirmação de coleta | Pode obrigar PIN/clique no grupo geral mesmo quando a Loja escolheu não confirmar. | ✅ Implementada (`ORDER-HANDOFF-02`) |
| Confirmação assistida de entrega | Em exceções justificadas, conclui o recebimento com motivo, nota e auditoria. | ✅ Implementada (`ORDER-HANDOFF-02`) |
| Fila de atendimento | Recebe conversas escaladas por Cliente, Loja ou Entregador. | 🟡 Parcial — código e correções concluídos; ainda falta a validação mais ampla do fluxo (`FLOW-COMMS-01`, `FLOW-COMMS-COR-01`) |
| Resposta e encerramento de atendimento | A Administração conversa com os participantes e registra o desfecho. | 🟡 Parcial (`FLOW-COMMS-01`) |
| Painel de incidentes | Lista ocorrências, evidências, prazos, responsáveis e histórico. | 🟡 Parcial (`OPS-EXCEPTIONS-01`) |
| Decisão estruturada de incidente | Permite reembolso exato, ausência de reembolso, reentrega ou apenas atribuição de responsabilidade. | 🟡 Parcial (`OPS-EXCEPTIONS-01`) |
| Exceção auditada de geolocalização, carga ou entrega | Trata casos especiais sem permitir alteração livre do histórico. | 🟡 Parcial (`OPS-EXCEPTIONS-01`) |
| Bloqueio de Cliente por abuso | Fazia parte dos requisitos iniciais, mas não há tarefa ativa nem interface administrativa atual. | 💡 Possibilidade sem tarefa ativa |
| Relatórios gerenciais e mini-ERP | Poderão reunir indicadores de pedidos, faturamento, falhas e operação. | 💡 Possibilidade sem tarefa ativa |

---

## 5. Pedidos, despacho e operação compartilhada

| Funcionalidade | Breve descrição | Estado |
| --- | --- | --- |
| Ciclo completo do pedido | Abrange pagamento, aceite, preparo, pedido pronto, busca de Entregador, entrega, retirada, cancelamento e falha. | ✅ Implementada |
| Histórico imutável de eventos | Registra quando e por quem cada mudança importante ocorreu. | ✅ Implementada |
| Itens e preços congelados | O pedido mantém o que foi comprado, mesmo que o cardápio mude depois. | ✅ Implementada |
| Aceite seguro do Entregador | Evita dupla atribuição em tentativas simultâneas. | ✅ Implementada |
| Direcionamento geral, próprio ou específico | Mantém públicos separados e evita que um turno receba oferta indevida. | ✅ Implementada |
| Cancelamento e despacho concorrentes | Garante que cancelamento, aceite, pagamento e pacote terminem em um único resultado válido. | ✅ Implementada (`ORD-CAN-01`) |
| Devolução centralizada | Casos com mercadoria sob responsabilidade do Entregador geram obrigação de retorno verificável. | ✅ Implementada (`DSP-RET-01`) |
| Confirmação segura de coleta e entrega | Usa PIN, QR e código do Cliente para provar cada passagem de responsabilidade. | ✅ Implementada (`ORDER-HANDOFF-02`) |
| Incidentes de pedido e entrega | Organiza ausência, endereço errado, item incorreto, atraso, avaria, risco, interrupção e resgate. | 🟡 Parcial (`OPS-EXCEPTIONS-01`) |
| Conversa por etapa de correção ou resgate | Dará a cada novo Entregador um canal próprio, sem revelar conversas do Entregador original. | 💡 Possibilidade registrada (`FLOW-COMMS-RUN-03`) |
| Área de entrega por bairros ou polígonos | Permitirá zonas, exclusões, taxas e prazos mais precisos do que o raio atual. | 💡 Possibilidade registrada (`DELIVERY-ZONES-01`) |
| Entrega pessoal ponto a ponto | Permitirá a uma pessoa enviar um pacote entre dois endereços, com regras próprias de itens, valor, prova e responsabilidade. | 💡 Possibilidade registrada (`DELIVERY-PERSONAL-01`) |

---

## 6. Comunicação e notificações

| Funcionalidade | Breve descrição | Estado |
| --- | --- | --- |
| Alertas de navegador para Cliente | Informa pagamento, mudanças do pedido, alteração, cancelamento, estorno e entrega. | ✅ Implementada (`NOT-PUSH-MATRIX-03`) |
| Alertas de navegador para Loja | Informa novo pedido, prazo, cancelamento, alteração, Entregador, devolução, vínculo e turno. | ✅ Implementada (`NOT-PUSH-MATRIX-03`) |
| Alertas de navegador para Entregador | Informa ofertas, cancelamentos, retornos, vínculos, turnos e vagas. | ✅ Implementada (`NOT-PUSH-MATRIX-03`, `NOT-PUSH-COR-03`) |
| Ativação clara de alertas | Explica permissão negada, navegador incompatível, configuração ausente, sucesso ou falha. | ✅ Implementada (`NOT-PUSH-UI-01`, `NOT-PUSH-COR-02`) |
| Atualização ao voltar para a tela | Recarrega os dados ao recuperar foco ou tornar a aba visível. | ✅ Implementada (`NOT-PUSH-COR-03`) |
| Remoção de alertas antigos | Fecha ofertas e ações que deixaram de ser válidas. | ✅ Implementada (`NOT-PUSH-MATRIX-03`) |
| Notificação sem dados pessoais | As mensagens de sistema usam texto genérico e consultam os detalhes somente depois da autenticação. | ✅ Implementada |
| Funcionamento sem notificação | O sistema consulta os dados oficiais quando o alerta não chega. | ✅ Implementada |
| Validação de notificações no ambiente público | O funcionamento local foi validado; ainda faltam cenários completos de falha, revogação e ambiente de testes. | 🟡 Parcial (`CAN-PUSH-COR-01`, `PUSH-STAGING-01`) |
| Conversa Cliente–Loja | Canal de texto ligado ao pedido, com indicador de não lidas. | 🟡 Parcial (`FLOW-COMMS-01`) |
| Conversa Cliente–Entregador | Fica disponível somente para o Entregador autorizado naquele trabalho. | 🟡 Parcial (`FLOW-COMMS-01`) |
| Conversa Loja–Entregador | Permanece utilizável durante devoluções pendentes. | 🟡 Parcial (`FLOW-COMMS-01`) |
| Escalonamento ao suporte | Qualquer canal elegível pode abrir um atendimento para a Administração. | 🟡 Parcial (`FLOW-COMMS-01`) |
| Correções de confiabilidade do chat | Corrigiram atualização, fechamento de atendimento e identificação dos participantes. | ✅ Implementada (`FLOW-COMMS-COR-01`) |
| Compartilhar localização na conversa | Permitirá enviar um ponto atual de forma consciente, sem alterar automaticamente endereço ou entrega. | 💡 Possibilidade registrada (`FLOW-COMMS-LOC-02`) |
| Alertas dentro do próprio aplicativo | Poderão aparecer como avisos contextuais mesmo quando a pessoa está em outra tela. | 💡 Possibilidade registrada (`PUSH-OVERLAY-01`) |
| Notificações automáticas por WhatsApp ou SMS | Poderão complementar os alertas do sistema, mas ainda não possuem tarefa ativa. | 💡 Possibilidade sem tarefa ativa |

---

## 7. Pagamentos e financeiro

| Funcionalidade | Breve descrição | Estado |
| --- | --- | --- |
| Pagamento online centralizado | Pix e cartão online usam uma conta da plataforma no Mercado Pago. | ✅ Implementada |
| Confirmação oficial do pagamento | O sistema consulta o provedor e não confia apenas no navegador do Cliente. | ✅ Implementada |
| Proteção contra avisos repetidos do provedor | Evita efeitos financeiros duplicados e limita consultas externas excessivas. | ✅ Implementada (`SEC-WEBHOOK-01`) |
| Expiração e conciliação | Pagamentos incertos ou atrasados são revistos até chegar a um estado seguro. | ✅ Implementada |
| Cancelamento e estorno | Operações externas são repetíveis sem devolver ou cobrar duas vezes. | ✅ Implementada |
| Livro financeiro imutável | Créditos, débitos, comissão, frete, devolução e ajustes são registrados sem editar o passado. | ✅ Implementada |
| Comissão sobre produtos | Calcula a comissão da plataforma sem aplicá-la ao frete. | ✅ Implementada |
| Crédito do Entregador | Registra frete, extra por entrega, diária e compensações. | ✅ Implementada |
| Débito correspondente da Loja | Toda compensação ao Entregador possui a cobrança equivalente da Loja. | ✅ Implementada |
| Faturas e repasses por período | Consolida o que a Loja deve e o que Lojas e Entregadores têm a receber. | ✅ Implementada |
| Pagamento real em produção | Depende de uma entrada pública de webhook segura, credenciais separadas e testes com dinheiro real controlado. | 🧭 Aguardando decisão (`PAY-LIVE-01`) |
| Pagamento administrado na entrega | A plataforma pretende controlar Pix na entrega, dinheiro e cartão por aproximação, em vez de apenas registrar a escolha. | 🧭 Aguardando decisões financeiras, jurídicas e de fornecedor (`PAY-COLLECT-02`) |
| Compatibilidade do Entregador com o pagamento | Futuramente, ofertas considerarão se a pessoa aceita dinheiro, Pix na entrega ou cartão por aproximação. | 🧭 Aguardando decisão (`PAY-COLLECT-02`) |
| Dívida de dinheiro em posse do Entregador | Futuramente, valores recebidos em espécie serão conciliados com ganhos e limites de exposição. | 🧭 Aguardando decisão (`PAY-COLLECT-02`) |
| Cartão por aproximação no celular | Depende da escolha de um fornecedor certificado e de integração nativa segura. | 🧭 Aguardando decisão (`PAY-COLLECT-02`) |
| Troca de forma de pagamento na porta | Permitirá mudar para outro meio compatível sem aceitar duas cobranças. | 🧭 Aguardando decisão (`PAY-COLLECT-02`) |
| Lembrete simples de cobrança na entrega | A proposta antiga de deixar o acerto fora da plataforma não será seguida. | 🕰️ Substituída por `PAY-COLLECT-02` (`PAY-COD-01`) |
| Autogestão de conta para recebimento | Loja e Entregador poderão cadastrar e corrigir destino de pagamento com proteção reforçada. | 💡 Possibilidade registrada (`FINANCE-SELF-SERVICE-01`) |

---

## 8. Contas, segurança e privacidade

### O que já existe

| Funcionalidade | Breve descrição | Estado |
| --- | --- | --- |
| Cadastro com e-mail verificado | Cliente e Entregador confirmam o e-mail antes do uso normal. | ✅ Implementada (`SEC-EMAIL-03A`) |
| Ativação segura do responsável da Loja | A Administração não escolhe a senha da Loja; o responsável cria a própria senha. | ✅ Implementada |
| Recuperação de senha | Usa código temporário e encerra sessões anteriores depois da troca. | ✅ Implementada (`SEC-EMAIL-03A`) |
| Senhas protegidas e versionadas | Usa proteção compatível com a infraestrutura e preparada para evolução. | ✅ Implementada (`SEC-PASSWORD-01`, `SEC-PASSWORD-COR-03`) |
| Aviso de senha conhecida em vazamentos | Alerta sobre senhas arriscadas sem enviar a senha completa ao serviço de consulta. | ✅ Implementada (`SEC-PASSWORD-01`, `SEC-PASSWORD-COR-01`, `SEC-PASSWORD-COR-02`) |
| Proteção contra abuso e robôs | Limita tentativas e usa Turnstile em ações sensíveis. | ✅ Implementada (`SEC-RATE-TURNSTILE`) |
| Acesso por função | Cliente, Loja, Entregador e Administração só entram nas áreas permitidas. | ✅ Implementada (`SEC-AUTHZ-BASE`) |
| Validação de conta e Loja ativa | Bloqueios, suspensões e encerramentos retiram o acesso e impedem novas operações. | ✅ Implementada (`SEC-STORE-STATE`) |
| Cabeçalhos e páginas internas protegidas | Documentação técnica e diagnóstico do banco não ficam expostos no ambiente público. | ✅ Implementada (`SEC-HEADERS-DOCS`) |
| Evidências privadas de devolução | Fotos são vistas apenas pelo Entregador responsável enquanto cabível, pela Loja dona e pela Administração. | ✅ Implementada (`SEC-MEDIA-01`) |
| Prazo e exclusão de evidências | Imagens vencem, ficam inacessíveis e são removidas por um processo controlado. | ✅ Implementada (`SEC-MEDIA-01`) |
| Tratamento seguro de imagens | JPEG, PNG e WebP são conferidos, redimensionados e convertidos antes de serem guardados. | ✅ Implementada (`SEC-UPLOAD-01`) |
| Limite de espaço por Loja | Controla o volume de imagens públicas e evidências privadas. | ✅ Implementada (`SEC-UPLOAD-01`) |
| Limpeza de arquivos órfãos | Remove imagens sem referência sem apagar conteúdo ainda utilizado. | ✅ Implementada (`SEC-UPLOAD-01`) |
| Proteção do webhook de pagamento | Valida assinatura, prazo, repetição e volume antes de consultar o provedor. | ✅ Implementada (`SEC-WEBHOOK-01`) |

### Melhorias já planejadas

| Funcionalidade | Breve descrição | Estado |
| --- | --- | --- |
| Redução de dados exibidos à Loja e Administração | Entregará somente as informações necessárias para cada tarefa operacional. | 📋 Planejada (`SEC-PRIVACY-01`) |
| Gestão de sessões e aparelhos | Mostrará aparelhos conectados, permitirá encerrar um ou todos e retirará tokens longos do armazenamento visível ao navegador. | 📋 Planejada (`SEC-SESSIONS-01`) |
| Limites para todos os serviços externos | Padronizará prazo, volume, repetição e tratamento de falhas de cada fornecedor. | 🟡 Parcial (`SEC-PROVIDER-LIMITS-01`) |
| Isolamento reforçado entre Lojas | Tornará mais difícil construir uma operação sem identificar explicitamente a Loja dona dos dados. | 📋 Planejada (`SEC-TENANCY-01`) |
| Autenticação reforçada para ações críticas | Exigirá uma segunda confirmação em finanças, bloqueios, devoluções e configurações sensíveis. | 📋 Planejada (`SEC-MFA-01`) |
| Troca verificada de e-mail e telefone | Confirmará o novo contato, avisará o antigo e encerrará sessões quando necessário. | 📋 Planejada (`SEC-IDENTITY-CHANGE-01`) |
| Higiene de segredos locais e da automação | Reforçará permissões, verificações automáticas e procedimentos de troca de chaves. | 📋 Planejada (`SEC-SECRETS-01`) |
| Aceite versionado de termos | Guardará qual versão de termos ou política foi aceita e pedirá novo aceite quando houver mudança relevante. | 📋 Planejada (`SEC-TERMS-01`) |
| Login com Google | Permitirá entrar com Google sem ligar contas diferentes apenas porque usam o mesmo e-mail. | 📋 Planejada (`ID-GOOGLE-01`) |
| Entrega de e-mail em produção | Depende de domínio próprio, configurações de autenticação e remetente verificado. | ⛔ Bloqueada por domínio (`EMAIL-PROD-01`) |
| Tratamento de e-mail devolvido ou denunciado | Evitará novas tentativas para endereços problemáticos e dará visibilidade à operação. | 📋 Planejada (`EMAIL-EVENTS-01`) |
| Entrada mais direta para confirmar e-mail | Levará a pessoa que tentou entrar direto à tela de código e reenvio, sem mensagem sem saída. | 📋 Planejada (`UX-EMAIL-01`) |

---

## 9. Plataforma, desempenho e liberação

| Funcionalidade | Breve descrição | Estado |
| --- | --- | --- |
| Ambiente público de testes | As três aplicações estão acessíveis para testes convidados, com dados e contas descartáveis. | 🟡 Parcial — publicação feita; ainda faltam cenários completos (`STAGING-REFRESH-01`) |
| Ambiente privado anterior | A base anterior com acesso restrito, banco, arquivos e permissões mínimas foi validada e preservada como histórico. | ✅ Implementada (`STAGING-PRIVATE`) |
| Consulta periódica configurável | O intervalo de segurança foi reduzido para evitar carga excessiva e continua configurável. | 🟡 Parcial — falta a última medição registrada (`PERF-POLL-01`) |
| Atualização orientada por eventos | Notificações e retorno à tela são a primeira opção; consulta periódica ocorre somente como segurança quando os alertas não estão saudáveis. | 🟡 Parcial — código pronto, medições finais pendentes (`PERF-REALTIME-02`) |
| Fluxo completo dos quatro públicos | O roadmap cobre Cliente, Loja, Entregador e Administração, priorizando operação diária segura. | 🟡 Parcial (`FLOW-ROLES-01`) |
| Observação e alertas operacionais | Já existem registros sanitizados e verificações automáticas; ainda faltam métricas, alertas e procedimentos completos de reversão. | 🟡 Parcial (`OPS-OBS-01`) |
| Políticas de proteção na borda | Incluirão regras de firewall, separação da Administração, HTTPS rígido e ausência de endereços alternativos desprotegidos. | ⛔ Bloqueada por domínio próprio (`EDGE-WAF-01`) |
| Infraestrutura separada de produção | Terá banco, arquivos, serviços, credenciais, cópias de segurança e permissões diferentes do ambiente de testes. | ⛔ Bloqueada por dependências de produção (`PROD-INFRA-01`) |
| Revisão final antes do lançamento | Incluirá segurança, testes de invasão, dependências, desempenho e acessibilidade. | 📋 Planejada (`ASSURANCE-01`) |
| Limpeza de documentação antiga | Corrigirá documentos históricos que ainda descrevem estados ultrapassados. | 📋 Planejada (`DOC-SEC-01`) |
| Orientação de planejamento do projeto | Define uma única etapa de planejamento e soluções proporcionais ao volume esperado. | ✅ Implementada (`DOC-AGENT-01`) |
| Catálogo humano de funcionalidades | Este documento consolida o estado do produto para leitores não técnicos. | ✅ Implementada (`DOC-FEATURE-CATALOG-01`) |
| Edição do catálogo em Word | Oferece o mesmo inventário em um arquivo `.docx` organizado com títulos e listas de marcadores. | ✅ Implementada (`DOC-FEATURE-CATALOG-02`) |
| Testes de data estáveis | Uma correção impede que um teste de vagas falhe apenas porque o calendário avançou. | ✅ Implementada (`TEST-CLOCK-01`) |
| Manutenção de componentes repetidos | Poderá unificar pequenas partes duplicadas sem reescrever a arquitetura. | 💡 Possibilidade registrada (`CODE-MAINT-01`) |
| Limite de arquivos observados no desenvolvimento | Evita que cópias e arquivos gerados impeçam a abertura das aplicações locais. | ✅ Implementada (`DEV-WATCH-01`) |
| Três aplicativos instaláveis | Cliente, Loja e Entregador poderão ter aplicativos Android/iOS separados, compartilhando a mesma base de produto; a Administração seguirá na web. | 💡 Possibilidade registrada (`NATIVE-APP-01`) |

---

## 10. Possibilidades futuras sem tarefa ativa

Estas ideias aparecem em requisitos ou discussões históricas, mas não possuem uma
tarefa oficial ativa. Portanto, não devem ser interpretadas como compromisso ou
prazo.

| Possibilidade | Breve descrição | Estado |
| --- | --- | --- |
| Cupons e promoções | Descontos, preço promocional e frete grátis por regra. | 💡 Possibilidade |
| Programa de fidelidade | Benefícios por frequência ou relacionamento com a Loja. | 💡 Possibilidade |
| Campanhas e publicidade | Divulgação paga, comunicação promocional e ferramentas de crescimento. | 💡 Possibilidade |
| Recomendações personalizadas | Sugestões de produtos ou Lojas com base no comportamento. | 💡 Possibilidade |
| Cartão salvo e compra em um clique | Reutilização segura de um meio de pagamento sem preencher os dados novamente. | 💡 Possibilidade |
| Parcelamento e autenticação adicional de cartão | Evolução do pagamento online caso a operação demonstre necessidade. | 💡 Possibilidade |
| Regenerar Pix no mesmo pedido | Criar uma nova cobrança quando o Pix anterior expirar, sem refazer o carrinho. | 💡 Possibilidade |
| Regras avançadas de recorrência para vagas | Exemplos: primeira segunda-feira do mês ou calendários mais complexos. | 💡 Possibilidade |
| Exclusão ou anonimização de conta pelo Cliente | Canal de autosserviço para direitos de privacidade, preservando somente dados legalmente necessários. | 💡 Possibilidade |
| Operação em vários fusos horários | Cada Loja passaria a ter seu próprio fuso, além do atual horário de São Paulo. | 💡 Possibilidade |
| Paginação e busca avançada em grandes volumes | Melhorias para milhares de Lojas, produtos ou pedidos por tela, quando o volume justificar. | 💡 Possibilidade |

---

## 11. Limites e decisões importantes

- A produção ainda **não está autorizada**. O ambiente publicado é de testes.
- Notificações ajudam a avisar, mas a informação oficial sempre vem do próprio
  sistema.
- A plataforma e o Entregador não absorvem o risco comercial da Loja. Custos de
  cancelamento, devolução e correção seguem as regras financeiras registradas.
- Fotos e futuros anexos precisam passar pela mesma proteção central antes de serem
  guardados.
- Recursos marcados como possibilidade podem mudar, ser divididos, ganhar uma tarefa
  formal ou ser descartados.
- Quando este catálogo e `docs/tasks.md` divergirem, `docs/tasks.md` prevalece até
  que o catálogo seja atualizado.

## 12. Referências usadas no levantamento

- Estado oficial das tarefas: [`tasks.md`](tasks.md)
- Visão e execução atual do produto: [`README.md`](../README.md)
- Requisitos funcionais de origem:
  [`2026-07-06-requisitos-funcionais-design.md`](superpowers/specs/2026-07-06-requisitos-funcionais-design.md)
- Proposta futura de entrega pessoal:
  [`2026-07-11-p2p-courier-future.md`](product/2026-07-11-p2p-courier-future.md)
- Telas e fluxos atuais das aplicações de Cliente, Loja, Administração e Entregador.
