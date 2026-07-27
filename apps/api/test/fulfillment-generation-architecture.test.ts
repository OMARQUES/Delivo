import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const servicesRoot = resolve(import.meta.dirname, '../src/services')
const migratedFacades = [
  'custody-handoff.service.ts',
  'delivery-assignment.service.ts',
  'delivery-job.service.ts',
  'fulfillment-address-change.service.ts',
  'fulfillment-arrival.service.ts',
  'fulfillment-delivery-attempt.service.ts',
  'assignment-interruption.service.ts',
  'rescue.service.ts',
]
const coreTables = [
  'fulfillmentTasks',
  'deliveryJobs',
  'deliveryJobTasks',
  'deliveryAssignments',
  'deliveryAssignmentTasks',
]
const authorizedCoreWriters = new Set([
  'fulfillment-generation.service.ts',
  'fulfillment-task.service.ts',
])
const productionRoots = [
  resolve(import.meta.dirname, '../src'),
  resolve(import.meta.dirname, '../../../packages/shared/src'),
  resolve(import.meta.dirname, '../../web/src'),
  resolve(import.meta.dirname, '../../driver/src'),
]
const legacySymbols = [
  /\bdeliveryBatches\b/,
  /\borderIncidents\b/,
  /\borderIncidentEvents\b/,
  /\bincidentClaimComponents\b/,
  /\bincidentFulfillment(?:Runs|RunRefusals|Orders|Items)\b/,
  /\bincidentRouteChangeProposals\b/,
  /\bactiveRecoveryRunId\b/,
  /\brecoveryCustodyGeneration\b/,
  /\breturnEvidence(?:Audit)?\b/,
  /\borders\.driverId\b/,
  /\borders\.batchId\b/,
  /\borders\.shiftId\b/,
  /\borders\.communicationDriverGeneration\b/,
  /\bFulfillmentRun(?:Kind|Status)?\b/,
  /\bFulfillmentLegStatus\b/,
  /\bRouteChangeProposalStatus\b/,
  /['"`]AWAITING_DRIVER['"`]/,
  /['"`]OUT_FOR_DELIVERY['"`]/,
  /['"`]DELIVERY_FAILED['"`]/,
  /['"`]RETURN_PENDING['"`]/,
  /\/(?:admin\/orders\/\$\{[^}]+\}|store\/me\/orders\/\$\{[^}]+\}|driver\/orders\/\$\{[^}]+\})\/confirm-return/,
  /\/return-evidence(?:\/|['"`])/,
  /\/admin\/returns(?:\/|['"`])/,
]

function productionFiles(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(root, entry.name)
    if (entry.isDirectory()) return productionFiles(path)
    return /\.(?:ts|vue)$/.test(entry.name) && !/\.(?:test|spec)\.ts$/.test(entry.name)
      ? [path]
      : []
  })
}

describe('single fulfillment-generation writer', () => {
  it.each(migratedFacades)('%s contains no direct core-table writer', (file) => {
    const source = readFileSync(resolve(servicesRoot, file), 'utf8')
    for (const table of coreTables) {
      expect(source, `${file} writes ${table}`).not.toMatch(
        new RegExp(`\\.(?:insert|update|delete)\\(\\s*${table}\\s*\\)`),
      )
    }
  })

  it('rejects every core-table writer outside the kernel and task repository', () => {
    const violations: string[] = []
    for (const file of productionFiles(servicesRoot)) {
      const name = file.split('/').at(-1)!
      if (authorizedCoreWriters.has(name)) continue
      const source = readFileSync(file, 'utf8')
      for (const table of coreTables) {
        if (new RegExp(`\\.(?:insert|update|delete)\\(\\s*${table}\\s*\\)`).test(source)) {
          violations.push(`${name}:${table}`)
        }
      }
    }
    expect(violations).toEqual([])
  })

  it('does not reintroduce the duplicate generation-settlement helpers', () => {
    const sources = migratedFacades
      .map((file) => readFileSync(resolve(servicesRoot, file), 'utf8'))
      .join('\n')
    expect(sources).not.toContain('settleDeliveredGeneration')
    expect(sources).not.toContain('releaseGenerationForTask')
  })

  it('contains no production dependency on the retired fulfillment engine', () => {
    const violations: string[] = []
    for (const file of productionRoots.flatMap(productionFiles)) {
      const source = readFileSync(file, 'utf8')
      for (const symbol of legacySymbols) {
        if (symbol.test(source)) {
          violations.push(`${file.replace(`${resolve(import.meta.dirname, '../../..')}/`, '')}: ${symbol.source}`)
        }
      }
    }
    expect(violations).toEqual([])
  })
})
