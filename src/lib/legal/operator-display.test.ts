import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { wrap } from '../auth/email-templates.ts'
import {
  OPERATOR,
  type OperatorIdentity,
  assertOperatorConfigured,
  unresolvedOperatorFields,
} from './operator.ts'
import { operatorForDisplay } from './operator-display.ts'

/**
 * The production refusal, asserted.
 *
 * Identity values are deliberately not repeated here: `operator.ts` is the only
 * file that may contain them. These tests check shape and consistency.
 *
 * This is the guard that stops a live commercial site publishing a `TODO:`
 * IČO — or, worse, an invented one. A guard nobody tests is a guard that gets
 * "simplified" into a fallback value the first time it inconveniences
 * somebody, so both branches are checked here.
 */

describe('operatorForDisplay', () => {
  const incomplete = { ...OPERATOR, registryNote: 'TODO: register entry' }

  it('renders the confirmed identity in production', () => {
    const display = operatorForDisplay(true)

    assert.equal(display.configured, true)
    assert.deepEqual(display.unresolved, [])
    assert.doesNotMatch(JSON.stringify(display.operator), /TODO:/)
  })

  it('REFUSES in production while a field is a placeholder, and names it', () => {
    assert.throws(
      () => operatorForDisplay(true, incomplete, true),
      /Operator identity is not configured.*Unresolved: registryNote./,
    )
  })

  it('REFUSES in production without the confirmation, even with full data', () => {
    assert.throws(
      () => operatorForDisplay(true, OPERATOR, false),
      /Operator identity is not configured/,
    )
  })

  it('renders placeholders outside production, marked as placeholders', () => {
    const display = operatorForDisplay(false, incomplete, true)

    assert.equal(display.configured, false)
    assert.match(display.operator.registryNote, /^TODO:/)
  })

  for (const [field, value] of [
    ['name', ''],
    ['street', '   '],
    ['city', 'TODO: city'],
    ['postalCode', '1234'],
    ['ico', '1234567'],
    // Eight digits, wrong check digit.
    ['ico', '12345678'],
    ['email', 'not-an-email'],
    ['supportEmail', ''],
    ['vatPayer', null],
    ['name', ' TODO: name'],
    ['name', 'todo: name'],
    ['countryCode', 'XX'],
    ['email', 'info@example.invalid'],
    ['email', 'info@example.com'],
  ] as const) {
    it(`REFUSES ${field} = ${JSON.stringify(value)}`, () => {
      const bad = { ...OPERATOR, [field]: value } as OperatorIdentity

      assert.deepEqual(unresolvedOperatorFields(bad), [field])
      assert.throws(() => assertOperatorConfigured(bad, true))
      assert.throws(() => operatorForDisplay(true, bad, true))
    })
  }

  for (const field of Object.keys(OPERATOR)) {
    it(`REFUSES a missing ${field} at run time`, () => {
      const bad = Object.fromEntries(
        Object.entries(OPERATOR).filter(([key]) => key !== field),
      ) as unknown as OperatorIdentity

      assert.deepEqual(unresolvedOperatorFields(bad), [field])
      assert.throws(() => assertOperatorConfigured(bad, true))
      assert.throws(() => operatorForDisplay(true, bad, true))
    })
  }

  it('REFUSES an empty or absent identity', () => {
    for (const bad of [{}, null]) {
      const identity = bad as unknown as OperatorIdentity

      assert.equal(
        unresolvedOperatorFields(identity).length,
        Object.keys(OPERATOR).length,
      )
      assert.throws(() => assertOperatorConfigured(identity, true))
    }
  })

  it('REFUSES a confirmation that is not exactly true', () => {
    for (const value of ['true', 1, null]) {
      assert.throws(() =>
        assertOperatorConfigured(OPERATOR, value as unknown as boolean),
      )
    }
  })

  it('is a non-VAT payer', () => {
    assert.equal(operatorForDisplay(true).operator.vatPayer, false)
  })

  it('uses one contact address for business and support', () => {
    const { operator } = operatorForDisplay(false)

    assert.match(operator.email, /^[^@\s]+@sazejchytre\.cz$/)
    assert.equal(operator.supportEmail, operator.email)
  })

  it('puts the same identity in the email footer', () => {
    const { operator, addressLine } = operatorForDisplay(false)
    const email = wrap({ heading: 'Test', paragraphs: [], isProduction: true })

    for (const body of [email.text, email.html]) {
      for (const value of [
        operator.name,
        addressLine,
        operator.ico,
        operator.email,
      ]) {
        assert.ok(body.includes(value))
      }
    }
  })

  it('builds a one-line address from the parts', () => {
    const display = operatorForDisplay(false)

    assert.equal(
      display.addressLine,
      `${display.operator.street}, ${display.operator.postalCode} ${display.operator.city}`,
    )
  })

  it('exposes no date of birth or personal identifier', () => {
    // The privacy rule from step 1, enforced rather than remembered: a sole
    // trader's business address and IČO are public register data; a date of
    // birth or a rodné číslo is not, and must never be stored or rendered.
    const keys = Object.keys(operatorForDisplay(false).operator)

    for (const forbidden of [
      'dateOfBirth',
      'birthDate',
      'rodneCislo',
      'birthNumber',
      'nationalId',
      'personalId',
    ]) {
      assert.equal(
        keys.includes(forbidden),
        false,
        `operator.ts must never carry ${forbidden}`,
      )
    }
  })
})
