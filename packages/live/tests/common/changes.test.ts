import { describe, expect, test } from 'vitest'
import Decimal from 'decimal.js'
import { changes } from '../../src'

function updated<Row>(before: Row, after: Row) {
  return { type: 'updated' as const, updated: { before, after } }
}

describe('changes', () => {
  test('keeps only changed fields, with their values from after', () => {
    expect(changes(updated({ id: 1, name: 'a', age: 30 }, { id: 1, name: 'b', age: 30 }))).toEqual({
      name: 'b',
    })
  })

  test('is empty when nothing changed', () => {
    expect(changes(updated({ id: 1, name: 'a' }, { id: 1, name: 'a' }))).toEqual({})
  })

  test('includes fields that became or stopped being null', () => {
    expect(changes(updated({ a: null, b: 'x' }, { a: 'x', b: null }))).toEqual({ a: 'x', b: null })
  })

  test('compares values by content', () => {
    const before = {
      date: new Date('2026-01-01'),
      decimal: new Decimal('1.50'),
      nan: new Decimal(NaN),
      float: NaN,
      bigint: 10n,
      bytes: Uint8Array.from([1, 2]),
      tags: ['a', 'b'],
      json: { a: [1, { b: 2 }] },
    }

    const after = {
      date: new Date('2026-01-01'),
      decimal: new Decimal('1.5'),
      nan: new Decimal(NaN),
      float: NaN,
      bigint: 10n,
      bytes: Uint8Array.from([1, 2]),
      tags: ['a', 'b'],
      json: { a: [1, { b: 2 }] },
    }

    expect(changes(updated(before, after))).toEqual({})
  })

  test('detects changes inside values', () => {
    const before = {
      date: new Date('2026-01-01'),
      decimal: new Decimal('1.5'),
      bigint: 10n,
      bytes: Uint8Array.from([1, 2]),
      tags: ['a', 'b'],
      json: { a: [1, { b: 2 }] } as unknown,
    }

    const after = {
      date: new Date('2026-01-02'),
      decimal: new Decimal('1.6'),
      bigint: 11n,
      bytes: Uint8Array.from([1, 3]),
      tags: ['a'],
      json: { a: [1, { b: 3 }] } as unknown,
    }

    expect(changes(updated(before, after))).toEqual(after)
  })

  test('tells JSON objects, arrays and nulls apart', () => {
    expect(changes(updated<{ json: unknown }>({ json: { 0: 'a' } }, { json: ['a'] }))).toEqual({
      json: ['a'],
    })
    expect(changes(updated<{ json: unknown }>({ json: {} }, { json: null }))).toEqual({
      json: null,
    })
    expect(changes(updated<{ json: unknown }>({ json: { a: 1 } }, { json: { b: 1 } }))).toEqual({
      json: { b: 1 },
    })
  })
})
