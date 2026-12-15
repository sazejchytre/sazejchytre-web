/**
 * Operator identity — THE single source of truth.
 *
 * The footer, legal pages (Obchodní podmínky, Zásady ochrany osobních údajů),
 * invoice templates, Stripe metadata and the JSON-LD `Organization` block all
 * import from this file. Never retype the operator name, address or IČO
 * anywhere else in the codebase: one wrong copy is a legal problem, and a grep
 * for the string is not a migration plan.
 *
 * PRIVACY: never add a date of birth, birth number (rodné číslo) or any other
 * personal identifier of the operator here or anywhere else. A sole trader's
 * business address and IČO are public register data; a date of birth is not,
 * and must not be stored or rendered.
 */

/** Marks a value that still needs to be supplied from the business register. */
const TODO_PREFIX = 'TODO:'

/** The one confirmed public address, used for business and for support. */
const CONTACT_EMAIL = 'info@sazejchytre.cz'

export interface OperatorIdentity {
  /** Registered business name exactly as it appears in the public register. */
  readonly name: string
  /** Street and number of the registered place of business. */
  readonly street: string
  /** City. */
  readonly city: string
  /** Postal code, e.g. "110 00". */
  readonly postalCode: string
  /** ISO 3166-1 alpha-2. */
  readonly countryCode: 'CZ'
  /** IČO — 8-digit Czech company identification number. */
  readonly ico: string
  /** Whether the operator is registered for VAT (plátce DPH). */
  readonly vatPayer: boolean
  /**
   * Register entry line shown in the footer and on invoices, e.g. the trade
   * licence office that maintains the entry.
   */
  readonly registryNote: string
  /** Primary contact address for legal and business correspondence. */
  readonly email: string
  /** Customer support address. May equal `email`. */
  readonly supportEmail: string
}

/**
 * Every value was supplied by the product owner and the register data was
 * checked against ARES and the trade register (SC-015). Change a value here
 * only when the owner or the register says so; never infer one.
 */
export const OPERATOR: OperatorIdentity = Object.freeze({
  name: 'Adam Veverka',
  street: 'Karla Hynka Máchy 1617',
  city: 'Frýdek-Místek',
  postalCode: '738 01',
  countryCode: 'CZ',
  ico: '23302828',
  // Confirmed by the owner and by the tax administration's VAT register.
  vatPayer: false,
  registryNote:
    'Fyzická osoba podnikající dle živnostenského zákona, evidovaná v živnostenském rejstříku.',
  email: CONTACT_EMAIL,
  supportEmail: CONTACT_EMAIL,
})

/**
 * Set to `true` only after every field above has been verified against the
 * public register AND the VAT status has been confirmed. Booleans cannot carry
 * a `TODO:` marker, so this flag covers them.
 */
export const OPERATOR_DETAILS_CONFIRMED: boolean = true

/**
 * Official IČO format: eight digits, the last one a check digit.
 *
 * This predicate, `isText` and `isEmail` are exported for one reader only: the
 * operator-snapshot classifier in `src/lib/accounting/synthetic.ts`, which has
 * to judge stored snapshots by exactly the rules that produced them.
 */
export function isValidIco(ico: string): boolean {
  if (!/^\d{8}$/.test(ico)) return false

  const digits = [...ico].map(Number)
  const sum = digits
    .slice(0, 7)
    .reduce((total, digit, index) => total + digit * (8 - index), 0)

  return digits[7] === (11 - (sum % 11)) % 10
}

/** A real, trimmed value: not blank and not a placeholder in any spelling. */
export const isText = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.trim() !== '' &&
  value === value.trim() &&
  !/^todo\b/i.test(value)

/** Addresses on these domains can never reach anybody (RFC 2606). */
const RESERVED_DOMAIN =
  /[@.](?:example\.(?:com|net|org)|example|invalid|test|localhost)$/i

export const isEmail = (value: unknown): boolean =>
  isText(value) &&
  /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value) &&
  !RESERVED_DOMAIN.test(value)

/**
 * One rule per field. The `Record` type makes a new field without a rule a
 * compile error, and checking the RULES rather than the object's own keys is
 * what makes a missing field fail at run time.
 */
const FIELD_RULES: Record<keyof OperatorIdentity, (value: unknown) => boolean> =
  {
    name: isText,
    street: isText,
    city: isText,
    postalCode: (value) => isText(value) && /^\d{3} \d{2}$/.test(value),
    countryCode: (value) => value === 'CZ',
    ico: (value) => isText(value) && isValidIco(value),
    vatPayer: (value) => typeof value === 'boolean',
    registryNote: isText,
    email: isEmail,
    supportEmail: isEmail,
  }

/**
 * Required fields that are missing, blank, a placeholder or malformed. Empty
 * when the data is complete. The argument exists so tests can prove that bad
 * data is refused.
 */
export function unresolvedOperatorFields(
  identity: OperatorIdentity = OPERATOR,
): readonly string[] {
  const values = (identity ?? {}) as Partial<OperatorIdentity>

  return (Object.keys(FIELD_RULES) as (keyof OperatorIdentity)[]).filter(
    (key) => !FIELD_RULES[key](values[key]),
  )
}

/**
 * Throw if operator data is still placeholder.
 *
 * Call this from any code path that renders operator identity publicly —
 * footer, invoice, JSON-LD — so placeholders can never reach production.
 */
export function assertOperatorConfigured(
  identity: OperatorIdentity = OPERATOR,
  confirmed: boolean = OPERATOR_DETAILS_CONFIRMED,
): void {
  const unresolved = unresolvedOperatorFields(identity)

  if (unresolved.length > 0 || confirmed !== true) {
    throw new Error(
      'Operator identity is not configured. Fill in src/lib/legal/operator.ts ' +
        `and set OPERATOR_DETAILS_CONFIRMED = true. Unresolved: ${
          unresolved.length > 0 ? unresolved.join(', ') : '(none)'
        }.`,
    )
  }
}

/** Single-line address, e.g. for invoice headers and JSON-LD. */
export function formatOperatorAddress(
  identity: OperatorIdentity = OPERATOR,
): string {
  return `${identity.street}, ${identity.postalCode} ${identity.city}`
}

/* -------------------------------------------------------------------------- */
/* Responsible gambling                                                       */
/* -------------------------------------------------------------------------- */

export interface ResponsibleGambling {
  /** Minimum age to use the service. */
  readonly minimumAge: 18
  readonly helpline: {
    readonly name: string
    readonly phone: string
    readonly url: string
  }
  /**
   * Czech-language disclaimer shown in the footer and before any tip content.
   *
   * TODO(legal): must state, in reviewed Czech wording, that the service
   *   1. provides informational analysis only,
   *   2. does not accept bets,
   *   3. does not broker or arrange gambling in any form,
   *   4. guarantees no result whatsoever.
   * Wording is deliberately not drafted here — it needs a lawyer, not an
   * approximation. Do not ship this string as-is.
   */
  readonly disclaimerCs: string
}

export const RESPONSIBLE_GAMBLING: ResponsibleGambling = Object.freeze({
  minimumAge: 18,
  helpline: Object.freeze({
    // TODO(legal): verify the current name, number and URL before publishing.
    // Czech national addiction help-line, which covers gambling.
    name: 'Národní linka pro odvykání',
    phone: '800 350 000',
    url: 'https://www.narodnilinka.cz/',
  }),
  disclaimerCs: `${TODO_PREFIX} Czech disclaimer wording — pending legal review`,
})

/** True once the disclaimer has been replaced with reviewed legal copy. */
export function isResponsibleGamblingCopyReady(): boolean {
  return !RESPONSIBLE_GAMBLING.disclaimerCs.startsWith(TODO_PREFIX)
}
