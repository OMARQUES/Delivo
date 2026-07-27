import { readFileSync } from 'node:fs'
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

describe('single fulfillment-generation writer', () => {
  it.each(migratedFacades)('%s contains no direct core-table writer', (file) => {
    const source = readFileSync(resolve(servicesRoot, file), 'utf8')
    for (const table of coreTables) {
      expect(source, `${file} writes ${table}`).not.toMatch(
        new RegExp(`\\.(?:insert|update|delete)\\(\\s*${table}\\s*\\)`),
      )
    }
  })

  it('does not reintroduce the duplicate generation-settlement helpers', () => {
    const sources = migratedFacades
      .map((file) => readFileSync(resolve(servicesRoot, file), 'utf8'))
      .join('\n')
    expect(sources).not.toContain('settleDeliveredGeneration')
    expect(sources).not.toContain('releaseGenerationForTask')
  })
})
