import { describe, expect, it } from 'vitest'
import {
  PASSWORD_MAX_LENGTH,
  isLocallyKnownPassword,
  normalizePassword,
  passwordCodePointLength,
  passwordMinLength,
  passwordStructureIssue,
} from './password-policy'

describe('password policy', () => {
  it('uses 8 code points for customers and 15 for privileged roles', () => {
    expect(passwordMinLength('CUSTOMER')).toBe(8)
    expect(passwordMinLength('DRIVER')).toBe(15)
    expect(passwordMinLength('STORE')).toBe(15)
    expect(passwordMinLength('ADMIN')).toBe(15)
  })

  it.each([
    ['CUSTOMER', 8],
    ['DRIVER', 15],
    ['STORE', 15],
    ['ADMIN', 15],
  ] as const)('enforces the minimum structurally for %s', (role, minimum) => {
    expect(passwordStructureIssue('x'.repeat(minimum - 1), role)).toBe('PASSWORD_TOO_SHORT')
    expect(passwordStructureIssue('x'.repeat(minimum), role)).toBeNull()
  })

  it('accepts 128 code points and rejects 129', () => {
    expect(passwordStructureIssue('x'.repeat(128), 'CUSTOMER')).toBeNull()
    expect(passwordStructureIssue('x'.repeat(129), 'CUSTOMER')).toBe('PASSWORD_TOO_LONG')
    expect(PASSWORD_MAX_LENGTH).toBe(128)
  })

  it('counts Unicode code points, not UTF-16 units, after NFC', () => {
    // 8 astral-plane emoji = 8 code points (16 UTF-16 units) → valid for CUSTOMER.
    expect(passwordCodePointLength('😀😀😀😀😀😀😀😀')).toBe(8)
    expect(passwordStructureIssue('😀'.repeat(8), 'CUSTOMER')).toBeNull()
    expect(passwordStructureIssue('😀'.repeat(7), 'CUSTOMER')).toBe('PASSWORD_TOO_SHORT')
  })

  it('rejects unpaired UTF-16 surrogates as invalid Unicode', () => {
    expect(passwordStructureIssue(`${'a'.repeat(10)}\uD800`, 'CUSTOMER')).toBe('PASSWORD_INVALID_UNICODE')
    expect(passwordStructureIssue(`\uDC00${'a'.repeat(10)}`, 'CUSTOMER')).toBe('PASSWORD_INVALID_UNICODE')
    // A well-formed surrogate pair (😀) is valid.
    expect(passwordStructureIssue('😀'.repeat(10), 'CUSTOMER')).toBeNull()
  })

  it('normalizes to NFC without trimming or case-folding', () => {
    expect(normalizePassword('  Café  ')).toBe('  Café  '.normalize('NFC'))
    expect(normalizePassword('  spaced  ')).toBe('  spaced  ')
    // Composed and decomposed café collapse to the same NFC value.
    expect(normalizePassword('café')).toBe('café'.normalize('NFC'))
  })

  it('classifies common passwords as a warning (not a structural issue)', () => {
    expect(isLocallyKnownPassword('SeNhA123')).toBe(true)
    expect(isLocallyKnownPassword('PASSWORDPASSWORD')).toBe(true)
    expect(isLocallyKnownPassword('a-unique-strong-passphrase-2026')).toBe(false)
    // Structure never rejects a common password (length permitting).
    expect(passwordStructureIssue('SeNhA123', 'CUSTOMER')).toBeNull()
  })

  it('matches the common list only exactly, never trimmed', () => {
    expect(isLocallyKnownPassword(' senha123 ')).toBe(false)
  })
})
