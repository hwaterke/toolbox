import {expect, test} from 'vitest'
import {epcPayload} from '../src/epc.ts'

test('writes every field, one per line', () => {
  expect(
    epcPayload({
      name: 'Proximus',
      iban: 'BE68539007547034',
      bic: 'GEBABEBB',
      cents: 4250,
      text: '+++123/4567/89002+++',
    })
  ).toBe(
    'BCD\n002\n1\nSCT\nGEBABEBB\nProximus\nBE68539007547034\nEUR42.50\n\n\n+++123/4567/89002+++'
  )
})

test('ends at the last filled field, and leaves out BIC and amount', () => {
  expect(epcPayload({name: 'Proximus', iban: 'BE68539007547034'})).toBe(
    'BCD\n002\n1\nSCT\n\nProximus\nBE68539007547034'
  )
})

test('rejects a payload over 331 bytes', () => {
  expect(() =>
    epcPayload({
      name: 'é'.repeat(70),
      iban: 'BE68539007547034',
      text: 'é'.repeat(140),
    })
  ).toThrow('holds 331 bytes and this one needs')
})
