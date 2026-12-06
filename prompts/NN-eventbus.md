<!-- Entra no prompt do primeiro módulo que precisar publicar um evento interno. Item vindo do prompt 01. -->

# NN - EventBus Interno

## Objetivo
Permitir que um módulo reaja a fatos de outro sem importá-lo diretamente (isolamento de módulos).

## Requisitos
1. `src/shared/events/`: `EventBus` em memória, tipado por um mapa de eventos (`nome → payload`), com `publish` e `subscribe`, injetado via construtor.
2. Falha de um assinante não derruba o publicador nem os outros assinantes: é logada com `event`.
3. Propaga `requestId`/`correlationId` para o contexto dos assinantes.

## Limite de uso
O EventBus é **em processo e sem garantia de entrega**: serve para reações locais (ex.: invalidar cache). Efeitos que não podem se perder (faturamento no ERP) vão pelo outbox + fila, nunca pelo EventBus.
