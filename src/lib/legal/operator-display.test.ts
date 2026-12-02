import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { wrap } from '../auth/email-templates.ts'
import {
  OPERATOR_DETAILS_CONFIRMED,
  assertOperatorConfigured,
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
  it('REFUSES in production while the identity is incomplete', () => {
    assert.throws(
      () => operatorForDisplay(true),
      /Operator identity is not configured/,
    )
  })

  it('names the unresolved fields in the refusal', () => {
    // So the message says what to fill in rather than only that something is
    // missing.
    assert.throws(() => operatorForDisplay(true), /Unresolved: registryNote\./)
  })

  it('renders the placeholders outside production, marked as placeholders', () => {
    const display = operatorForDisplay(false)

    assert.equal(display.configured, false)
    // Visible, so a developer can see what is missing in the footer.
    assert.match(display.operator.registryNote, /^TODO:/)
  })

  it('leaves exactly the fields nobody has supplied unresolved', () => {
    // The register entry must come from the owner. Update this expectation when
    // it does; never fill the field with a guess to make the list shorter.
    assert.deepEqual(operatorForDisplay(false).unresolved, ['registryNote'])
  })

  it('carries a well-formed IČO, postal code and address', () => {
    const { operator, addressLine } = operatorForDisplay(false)

    assert.match(operator.ico, /^\d{8}$/)
    // Official check digit: catches a typo that still has eight digits.
    const digits = [...operator.ico].map(Number)
    const sum = digits
      .slice(0, 7)
      .reduce((total, digit, index) => total + digit * (8 - index), 0)
    assert.equal(digits[7], (11 - (sum % 11)) % 10)

    assert.match(operator.postalCode, /^\d{3} \d{2}$/)
    for (const part of [operator.name, operator.street, operator.city]) {
      assert.notEqual(part.trim(), '')
      assert.equal(part, part.trim())
    }
    assert.doesNotMatch(addressLine, /TODO:/)
  })

  it('uses one contact address for business and support', () => {
    const { operator } = operatorForDisplay(false)

    assert.match(operator.email, /^[^@\s]+@sazejchytre\.cz$/)
    assert.equal(operator.supportEmail, operator.email)
  })

  it('puts the same identity in the email footer', () => {
    const { operator, addressLine } = operatorForDisplay(false)
    const email = wrap({ heading: 'Test', paragraphs: [], isProduction: false })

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

  it('refuses to render an email in production while incomplete', () => {
    assert.throws(
      () => wrap({ heading: 'Test', paragraphs: [], isProduction: true }),
      /Operator identity is not configured/,
    )
    assert.throws(assertOperatorConfigured, /Unresolved: registryNote\./)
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

  /**
   * The VAT status is not confirmed, so the flag must stay false even once the
   * register entry is filled in. When both are confirmed, this test fails — which is
   * the prompt to invert the expectations rather than to delete the guard.
   */
  it('still has OPERATOR_DETAILS_CONFIRMED false, as of this step', () => {
    assert.equal(
      OPERATOR_DETAILS_CONFIRMED,
      false,
      'Operator details are now confirmed. Update the expectations in this ' +
        'file: operatorForDisplay(true) should no longer throw, and ' +
        'configured should be true. Do NOT delete the refusal itself.',
    )
  })
})
