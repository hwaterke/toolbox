import {describe, expect, test} from 'vitest'
import {
  formatAmount,
  formatIban,
  parseAmount,
  parseBic,
  parseIban,
  parseOgm,
  parseText,
} from '../src/validate.ts'

describe('parseIban', () => {
  test('accepts valid IBANs with spaces and in lower case', () => {
    expect(parseIban('be68 5390 0754 7034')).toBe('BE68539007547034')
    expect(parseIban('NL91ABNA0417164300')).toBe('NL91ABNA0417164300')
    expect(parseIban('DE89 3704 0044 0532 0130 00')).toBe(
      'DE89370400440532013000'
    )
  })

  test('rejects a wrong checksum', () => {
    expect(() => parseIban('BE68539007547035')).toThrow('checksum is wrong')
  })

  test('rejects the wrong length for the country', () => {
    expect(() => parseIban('BE6853900754703')).toThrow(
      'BE IBANs have 16 characters, not 15'
    )
  })

  test('rejects a country outside SEPA', () => {
    expect(() => parseIban('US64SVBKUS6S3300958879')).toThrow(
      'US is not a SEPA country'
    )
  })

  test('rejects text that is not an IBAN', () => {
    expect(() => parseIban('hello')).toThrow('not an IBAN')
  })
})

test('formatIban groups by 4', () => {
  expect(formatIban('BE68539007547034')).toBe('BE68 5390 0754 7034')
  expect(formatIban('NL91ABNA0417164300')).toBe('NL91 ABNA 0417 1643 00')
})

describe('parseBic', () => {
  test('accepts 8 and 11 characters', () => {
    expect(parseBic('gebabebb')).toBe('GEBABEBB')
    expect(parseBic('GEBABEBB36A')).toBe('GEBABEBB36A')
  })

  test('rejects any other shape', () => {
    expect(() => parseBic('GEBABE')).toThrow('not a BIC')
    expect(() => parseBic('1EBABEBB')).toThrow('not a BIC')
  })
})

describe('parseAmount', () => {
  test('accepts a dot or a comma, and up to 2 decimals', () => {
    expect(parseAmount('42.50')).toBe(4250)
    expect(parseAmount('42,5')).toBe(4250)
    expect(parseAmount('42')).toBe(4200)
    expect(parseAmount('0.01')).toBe(1)
    expect(parseAmount('999999999.99')).toBe(99_999_999_999)
  })

  test('rejects zero, too much, negatives and 3 decimals', () => {
    for (const input of ['0', '0.00', '1000000000', '-5', '1.234', 'abc']) {
      expect(() => parseAmount(input)).toThrow(`amount ${input}`)
    }
  })
})

test('formatAmount always writes 2 decimals', () => {
  expect(formatAmount(4250)).toBe('42.50')
  expect(formatAmount(1)).toBe('0.01')
  expect(formatAmount(100)).toBe('1.00')
})

describe('parseOgm', () => {
  test('accepts any punctuation and returns the standard form', () => {
    expect(parseOgm('+++123/4567/89002+++')).toBe('+++123/4567/89002+++')
    expect(parseOgm('***123/4567/89002***')).toBe('+++123/4567/89002+++')
    expect(parseOgm('123 4567 89002')).toBe('+++123/4567/89002+++')
  })

  test('uses 97 when the first 10 digits are a multiple of 97', () => {
    // 0000000097 mod 97 is 0.
    expect(parseOgm('000000009797')).toBe('+++000/0000/09797+++')
    expect(() => parseOgm('000000009700')).toThrow('checksum is wrong')
  })

  test('rejects a wrong checksum or a wrong digit count', () => {
    expect(() => parseOgm('+++123/4567/89012+++')).toThrow('checksum is wrong')
    expect(() => parseOgm('12345')).toThrow('needs 12 digits')
  })
})

describe('parseText', () => {
  test('counts characters, not bytes', () => {
    expect(parseText('name', ` ${'é'.repeat(70)} `, 70)).toBe('é'.repeat(70))
    expect(() => parseText('name', 'é'.repeat(71), 70)).toThrow(
      'name: 71 characters, the maximum is 70'
    )
  })

  test('rejects empty and multi-line text', () => {
    expect(() => parseText('name', '  ', 70)).toThrow('name: is empty')
    expect(() => parseText('text', 'a\nb', 140)).toThrow('must be one line')
  })
})
