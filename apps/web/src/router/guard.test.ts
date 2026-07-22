import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { router } from './index'
import { useAuthStore } from '../stores/auth'

beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
})

describe('route guards', () => {
  it('redirects anonymous from /loja to /login with redirect query', async () => {
    await router.push('/loja')
    await router.isReady()
    expect(router.currentRoute.value.name).toBe('login')
    expect(router.currentRoute.value.query.redirect).toBe('/loja/pedidos')
  })

  it('blocks wrong-role from /admin (customer → home)', async () => {
    const auth = useAuthStore()
    auth.$patch({
      user: { id: 'u', name: 'A', role: 'CUSTOMER', status: 'ACTIVE', phone: null, email: 'customer@example.test' },
      accessToken: 'a',
      refreshToken: 'r',
    })
    await router.push('/admin')
    expect(router.currentRoute.value.name).toBe('home')
  })

  it('redirects anonymous from customer auth routes to /login', async () => {
    await router.push('/checkout')
    expect(router.currentRoute.value.name).toBe('login')
    expect(router.currentRoute.value.query.redirect).toBe('/checkout')
  })

  it('allows public routes + store deep-link anonymously', async () => {
    await router.push('/PizzariaX')
    expect(router.currentRoute.value.name).toBe('store-catalog')
    await router.push('/')
    expect(router.currentRoute.value.name).toBe('home')
  })

  it('allows finance views for the correct roles', async () => {
    const auth = useAuthStore()
    auth.$patch({
      user: { id: 's', name: 'Loja', role: 'STORE', status: 'ACTIVE', phone: null, email: 'store@example.test' },
      accessToken: 'a',
      refreshToken: 'r',
    })
    await router.push('/loja/financeiro')
    expect(router.currentRoute.value.name).toBe('store-finance')

    auth.$patch({
      user: { id: 'a', name: 'Admin', role: 'ADMIN', status: 'ACTIVE', phone: null, email: 'admin@example.test' },
      accessToken: 'a',
      refreshToken: 'r',
    })
    await router.push('/admin/financeiro')
    expect(router.currentRoute.value.name).toBe('admin-finance')
  })

  it('guards each conversation surface by its owning role', async () => {
    const auth = useAuthStore()
    auth.$patch({
      user: { id: 'c', name: 'Cliente', role: 'CUSTOMER', status: 'ACTIVE', phone: null, email: 'customer@example.test' },
      accessToken: 'a', refreshToken: 'r',
    })
    await router.push('/pedido/00000000-0000-4000-8000-000000000001/conversas')
    expect(router.currentRoute.value.name).toBe('order-conversations')
    await router.push('/loja/pedidos/00000000-0000-4000-8000-000000000001/conversas')
    expect(router.currentRoute.value.name).toBe('home')

    auth.$patch({ user: { ...auth.user!, role: 'ADMIN' }, accessToken: 'a', refreshToken: 'r' })
    await router.push('/admin/atendimentos')
    expect(router.currentRoute.value.name).toBe('admin-support')
  })
})
