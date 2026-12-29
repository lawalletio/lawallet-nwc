import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import path from 'node:path'
import readline from 'node:readline/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promptConfirm, promptText } from '../src/lib/prompt.js'

const promptModuleUrl = pathToFileURL(
  path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../src/lib/prompt.js'
  )
).href

// Puts a scripted "human" behind prompt.js: stdin claims to be a terminal and
// readline answers with `answer`. Returns what was asked and whether the
// interface was released.
function terminal(t, answer) {
  const original = process.stdin.isTTY
  const seen = { questions: [], opened: 0, closed: 0 }

  process.stdin.isTTY = true
  t.after(() => {
    process.stdin.isTTY = original
  })
  t.mock.method(readline, 'createInterface', () => {
    seen.opened += 1

    return {
      question: async question => {
        seen.questions.push(question)
        return answer
      },
      close() {
        seen.closed += 1
      }
    }
  })

  return seen
}

function noTerminal(t) {
  const original = process.stdin.isTTY
  const opened = t.mock.method(readline, 'createInterface', () => {
    throw new Error('readline must not be opened without a terminal')
  })

  process.stdin.isTTY = false
  t.after(() => {
    process.stdin.isTTY = original
  })

  return opened
}

// Runs a one-off script in a child Node with the given stdin and reports how
// it ended. Used for the cases that are about the real stdin, not a mock.
function runScript(source, { stdin }) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--input-type=module', '-e', source],
      { stdio: [stdin, 'pipe', 'pipe'] }
    )
    let stdout = ''

    child.stdout.on('data', chunk => {
      stdout += chunk
    })
    child.on('error', reject)
    child.on('close', code => resolve({ code, stdout }))

    if (stdin === 'pipe') child.stdin.end()
  })
}

// ---------------------------------------------------------------------------
// promptText
// ---------------------------------------------------------------------------

test('promptText: the typed answer is returned with surrounding whitespace removed', async t => {
  const seen = terminal(t, '  ./my installs \t')

  assert.equal(
    await promptText({ message: 'Base directory', defaultValue: '.' }),
    './my installs'
  )
  assert.deepEqual(seen.questions, ['Base directory [.]: '])
})

test('promptText: an empty or whitespace-only answer falls back to the default', async t => {
  terminal(t, '   ')

  assert.equal(
    await promptText({ message: 'Base directory', defaultValue: '.' }),
    '.'
  )
})

test('promptText: without a default no "[…]" hint is shown and an empty answer is the empty string', async t => {
  const seen = terminal(t, '')

  assert.equal(await promptText({ message: 'Name' }), '')
  assert.deepEqual(seen.questions, ['Name: '])
})

test('promptText: the readline interface is closed after the answer so the process can exit', async t => {
  const seen = terminal(t, 'x')

  await promptText({ message: 'Name' })

  assert.deepEqual([seen.opened, seen.closed], [1, 1])
})

test('promptText: skipPrompt returns the default without asking, even at a terminal', async t => {
  const seen = terminal(t, 'typed')

  assert.equal(
    await promptText({ message: 'Dir', defaultValue: '.', skipPrompt: true }),
    '.'
  )
  assert.equal(seen.opened, 0)
})

test('promptText: without a terminal on stdin it returns the default and never opens readline', async t => {
  const opened = noTerminal(t)

  assert.equal(await promptText({ message: 'Dir', defaultValue: '.' }), '.')
  assert.equal(await promptText({ message: 'Dir' }), '')
  assert.equal(opened.mock.callCount(), 0)
})

// ---------------------------------------------------------------------------
// promptConfirm
// ---------------------------------------------------------------------------

for (const answer of ['y', 'Y', 'yes', ' YES ']) {
  test(`promptConfirm: ${JSON.stringify(answer)} confirms, even when the default is no`, async t => {
    terminal(t, answer)

    assert.equal(
      await promptConfirm({ message: 'Go?', defaultValue: false }),
      true
    )
  })
}

for (const answer of ['n', 'no', 'N', 'maybe', 'yep', '1', 'true']) {
  test(`promptConfirm: ${JSON.stringify(answer)} is not a yes — only y/yes confirm, even when the default is yes`, async t => {
    terminal(t, answer)

    assert.equal(
      await promptConfirm({ message: 'Go?', defaultValue: true }),
      false
    )
  })
}

test('promptConfirm: an empty answer takes the default, and the hint capitalises that default', async t => {
  const seen = terminal(t, '  ')

  assert.equal(await promptConfirm({ message: 'Go?' }), true)
  assert.equal(
    await promptConfirm({ message: 'Go?', defaultValue: true }),
    true
  )
  assert.equal(
    await promptConfirm({ message: 'Go?', defaultValue: false }),
    false
  )
  assert.deepEqual(seen.questions, [
    'Go? [Y/n]: ',
    'Go? [Y/n]: ',
    'Go? [y/N]: '
  ])
  assert.equal(seen.closed, 3)
})

test('promptConfirm: skipPrompt returns the default without asking', async t => {
  const seen = terminal(t, 'n')

  assert.equal(await promptConfirm({ message: 'Go?', skipPrompt: true }), true)
  assert.equal(
    await promptConfirm({
      message: 'Go?',
      defaultValue: false,
      skipPrompt: true
    }),
    false
  )
  assert.equal(seen.opened, 0)
})

test('promptConfirm: without a terminal on stdin it returns the default and never opens readline', async t => {
  const opened = noTerminal(t)

  assert.equal(await promptConfirm({ message: 'Go?' }), true)
  assert.equal(
    await promptConfirm({ message: 'Go?', defaultValue: false }),
    false
  )
  assert.equal(opened.mock.callCount(), 0)
})

// ---------------------------------------------------------------------------
// real stdin
// ---------------------------------------------------------------------------

const askBoth = `
  const { promptConfirm, promptText } = await import(${JSON.stringify(promptModuleUrl)})
  const text = await promptText({ message: 'Dir', defaultValue: 'fallback' })
  const confirmed = await promptConfirm({ message: 'Go?', defaultValue: false })
  console.log(JSON.stringify({ text, confirmed }))
`

for (const stdin of ['ignore', 'pipe']) {
  test(
    `closed stdin (${stdin === 'ignore' ? '/dev/null' : 'a pipe at EOF'}): prompts resolve to their defaults instead of hanging`,
    { timeout: 20_000 },
    async () => {
      const { code, stdout } = await runScript(askBoth, { stdin })

      assert.equal(code, 0)
      assert.deepEqual(JSON.parse(stdout), {
        text: 'fallback',
        confirmed: false
      })
    }
  )
}

test(
  'a terminal that reaches EOF mid-question (Ctrl-D) settles the prompt instead of ending the process silently',
  {
    timeout: 20_000,
    todo: 'bug: rl.question() never settles when the input closes, so the CLI exits 0 half-way through an install with no error'
  },
  async () => {
    const { stdout } = await runScript(
      `
        process.stdin.isTTY = true
        const { promptConfirm } = await import(${JSON.stringify(promptModuleUrl)})
        promptConfirm({ message: 'Go?' }).then(
          value => console.log('settled:' + value),
          error => console.log('settled:' + error.message)
        )
      `,
      { stdin: 'pipe' }
    )

    assert.match(stdout, /settled:/)
  }
)
