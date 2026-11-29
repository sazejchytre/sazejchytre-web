import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  checkAdministratorPassword,
  needsPassword,
  parseCommandArguments,
  passwordFromStdinText,
  setsPassword,
} from './init-args.ts'

describe('parseCommandArguments', () => {
  it('reads init with email and name, normalising the email', () => {
    assert.deepEqual(
      parseCommandArguments([
        'init',
        '--email',
        ' Owner@Example.TEST ',
        '--name',
        'Owner',
      ]),
      {
        ok: true,
        value: {
          command: 'init',
          email: 'owner@example.test',
          name: 'Owner',
          passwordFromStdin: false,
        },
      },
    )
  })

  it('accepts --flag=value and --password-stdin', () => {
    const parsed = parseCommandArguments([
      'verify',
      '--email=owner@example.test',
      '--password-stdin',
    ])
    assert.ok(parsed.ok && parsed.value.passwordFromStdin)
  })

  it('recover takes --email or --id, optionally a new email and name', () => {
    assert.ok(parseCommandArguments(['recover', '--id', '7']).ok)
    assert.ok(
      parseCommandArguments(['recover', '--email', 'a@b.cz', '--name', 'A']).ok,
    )
    const byId = parseCommandArguments([
      'recover',
      '--id',
      '7',
      '--email',
      'new@b.cz',
    ])
    assert.ok(byId.ok && byId.value.id === 7 && byId.value.email === 'new@b.cz')
    assert.equal(parseCommandArguments(['recover']).ok, false)
    assert.equal(parseCommandArguments(['recover', '--id', '0']).ok, false)
    assert.equal(parseCommandArguments(['recover', '--id', 'x']).ok, false)
  })

  it('status takes no options', () => {
    assert.ok(parseCommandArguments(['status']).ok)
    assert.equal(
      parseCommandArguments(['status', '--email', 'a@b.cz']).ok,
      false,
    )
  })

  it('requires a known command', () => {
    assert.equal(parseCommandArguments([]).ok, false)
    assert.equal(parseCommandArguments(['--email', 'a@b.cz']).ok, false)
    assert.equal(parseCommandArguments(['reset']).ok, false)
  })

  it('never accepts the password as an argument', () => {
    for (const argv of [
      ['init', '--email', 'a@b.cz', '--name', 'x', '--password', 'secret'],
      ['verify', '--email', 'a@b.cz', '--password=secret'],
    ]) {
      const parsed = parseCommandArguments(argv)
      assert.equal(parsed.ok, false)
      assert.ok(!parsed.ok && /not accepted as an argument/.test(parsed.error))
    }
  })

  it('init requires a valid email and a name', () => {
    assert.equal(parseCommandArguments(['init', '--name', 'x']).ok, false)
    assert.equal(
      parseCommandArguments(['init', '--email', 'nope', '--name', 'x']).ok,
      false,
    )
    assert.equal(parseCommandArguments(['init', '--email', 'a@b.cz']).ok, false)
    assert.equal(
      parseCommandArguments(['init', '--email', 'a@b.cz', '--name', ' ']).ok,
      false,
    )
  })

  it('rejects unknown arguments', () => {
    assert.equal(
      parseCommandArguments([
        'init',
        '--email',
        'a@b.cz',
        '--name',
        'x',
        '--force',
      ]).ok,
      false,
    )
  })
})

describe('password needs per command', () => {
  it('status needs none; init and recover set one; verify checks one', () => {
    assert.equal(needsPassword('status'), false)
    assert.equal(needsPassword('verify'), true)
    assert.equal(setsPassword('init'), true)
    assert.equal(setsPassword('recover'), true)
    assert.equal(setsPassword('verify'), false)
  })
})

describe('checkAdministratorPassword', () => {
  it('requires at least 16 characters', () => {
    assert.equal(checkAdministratorPassword('fifteen-chars-x').ok, false)
    assert.equal(checkAdministratorPassword('sixteen-chars-xy').ok, true)
  })

  it('applies the common-password list', () => {
    assert.deepEqual(checkAdministratorPassword('ASDFGHJKLZXCVBNM'), {
      ok: false,
      error: 'The password is on the list of common passwords.',
    })
  })

  it('refuses spaces only, and absurdly long input', () => {
    assert.equal(checkAdministratorPassword(' '.repeat(16)).ok, false)
    assert.equal(checkAdministratorPassword('x'.repeat(500)).ok, false)
  })
})

describe('passwordFromStdinText', () => {
  it('removes exactly one trailing newline', () => {
    assert.equal(passwordFromStdinText('secret\n'), 'secret')
    assert.equal(passwordFromStdinText('secret\r\n'), 'secret')
    assert.equal(passwordFromStdinText('secret\n\n'), 'secret\n')
    assert.equal(passwordFromStdinText(' secret '), ' secret ')
  })
})
