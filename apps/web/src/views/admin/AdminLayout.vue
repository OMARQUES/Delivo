<template>
  <div class="min-h-screen">
    <header class="flex items-center gap-4 border-b p-4">
      <span class="font-semibold">Admin da Plataforma</span>
      <nav class="flex gap-3 text-sm">
        <RouterLink to="/admin/lojas" class="underline">Lojas</RouterLink>
        <RouterLink to="/admin/entregadores" class="underline">Entregadores</RouterLink>
        <RouterLink to="/admin/financeiro" class="underline">Financeiro</RouterLink>
        <RouterLink to="/admin/devolucoes" class="underline">Devoluções</RouterLink>
        <RouterLink to="/admin/configuracoes" class="underline">Configurações</RouterLink>
        <RouterLink to="/admin/handoff" class="underline">Confirmação assistida</RouterLink>
        <RouterLink to="/admin/atendimentos" class="underline">Atendimentos</RouterLink>
        <RouterLink to="/admin/incidentes" class="underline">Incidentes</RouterLink>
        <RouterLink to="/seguranca" class="underline">Segurança</RouterLink>
      </nav>
    </header>
    <RouterView />
  </div>
</template>
