import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, SessionState, TurnCompleteInput } from 'claude-code'
import { pickSound, plan, summary } from './register'

// The test session's system is unknown to the plugin, so it plays sounds alone.
const harness = (on: On) => {
  const clock = mock.clock(on)
  const played: string[] = []
  const ran: (readonly string[])[] = []
  const logs: string[] = []
  on('ui.log', (_, e) => {
    logs.push(e.text)
    return { value: undefined }
  })
  on('session.cwd', () => ({ value: '/Users/me/my-app' }))
  on('audio.play', (_, e) => {
    if (e.clip.asset !== undefined) played.push(e.clip.asset)
    return { value: undefined }
  })
  on('process.run', (_, e) => {
    ran.push(e.argv)
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('session.state', (_, e) => ({ status: e.status }))
  on('classic.Notification', () => ({}))
  on('tool.call', () => ({ deny: 'no dialogs in tests' }))
  return { played, ran, logs, clock }
}
type Harness = ReturnType<typeof harness>

const turn = (fields: Partial<TurnCompleteInput> = {}) =>
  ({
    answer: 'Fixed the login bug.\n\nDetails follow.',
    durationMs: 1200,
    turnId: 't1',
    reason: 'answer',
    isAborted: false,
    ...fields,
  }) as TurnCompleteInput

// Each act lets the plugin's background work run before the test looks.
const end = async ($: Engine, h: Harness, fields: Partial<TurnCompleteInput> = {}) => {
  const result = await $.turn.complete(turn(fields))
  await h.clock.settle()
  return result
}
const wait = async ($: Engine, h: Harness, state: SessionState) => {
  await $.session.state(state)
  await h.clock.settle()
}
const notify = async ($: Engine, h: Harness, notification_type: string, message: string) => {
  await $.classic.Notification({ notification_type, message })
  await h.clock.settle()
}
const ask = async ($: Engine, h: Harness) => {
  await $.tool.call({
    tool: 'AskUserQuestion',
    questions: [{
      question: 'Which database should we use?',
      header: 'Database',
      multiSelect: false,
      options: [{ label: 'Postgres', description: '' }, { label: 'SQLite', description: '' }],
    }],
  }).catch(() => undefined)
  await h.clock.settle()
}

const NOTE = { title: 'Claude Code · my-app', body: 'Fixed the login bug.', sound: 'bell', banner: true, root: 'C:\\plugins\\heads-up' } as const

test('done: rings the bell, and keeps the answer', async ($, on) => {
  const h = harness(on)
  const result = await end($, h)

  expect(h.logs).toEqual([])
  expect(result.text).toBe('Fixed the login bug.\n\nDetails follow.')
  expect(h.played).toEqual(['sounds/bell.wav'])
})

test('done: plays the sound you picked', { options: { doneSound: 'marimba' } }, async ($, on) => {
  const h = harness(on)
  await end($, h)

  expect(h.played).toEqual(['sounds/marimba.wav'])
})

test('done: quiet when a subagent finishes', async ($, on) => {
  const h = harness(on)
  await end($, h, { agentId: 'a1' })

  expect(h.played).toEqual([])
})

test('done: quiet when you interrupt the turn', async ($, on) => {
  const h = harness(on)
  await end($, h, { isAborted: true, reason: 'aborted' })

  expect(h.played).toEqual([])
})

test('done: quiet with its sound off and notifications off', { options: { doneSound: 'off', notification: false } }, async ($, on) => {
  const h = harness(on)
  await end($, h)

  expect(h.played).toEqual([])
  expect(h.ran).toEqual([])
})

test('decision: a permission prompt plays the attention sound', async ($, on) => {
  const h = harness(on)
  await notify($, h, 'permission_prompt', 'Claude needs your permission to use Bash')

  expect(h.logs).toEqual([])
  expect(h.played).toEqual(['sounds/attention.wav'])
})

test('decision: a wait reported by session.state plays it too', async ($, on) => {
  const h = harness(on)
  await wait($, h, { status: 'waiting', waitingFor: 'sandbox request' })

  expect(h.played).toEqual(['sounds/attention.wav'])
})

test('decision: plays the sound you picked', { options: { decisionSound: 'chime' } }, async ($, on) => {
  const h = harness(on)
  await notify($, h, 'permission_prompt', 'Claude needs your permission to use Bash')

  expect(h.played).toEqual(['sounds/chime.wav'])
})

test('decision: one prompt reported three ways plays once', async ($, on) => {
  const h = harness(on)
  await ask($, h)
  await notify($, h, 'permission_prompt', 'Claude needs your permission to use AskUserQuestion')
  await wait($, h, { status: 'waiting', waitingFor: 'permission prompt' })

  expect(h.played).toEqual(['sounds/attention.wav'])
})

test('decision: quiet while busy, idle, in a menu you opened, or on the idle reminder', async ($, on) => {
  const h = harness(on)
  await wait($, h, { status: 'busy' })
  await wait($, h, { status: 'idle' })
  await wait($, h, { status: 'waiting', waitingFor: 'dialog open' })
  await notify($, h, 'idle_prompt', 'Claude is waiting for your input')

  expect(h.played).toEqual([])
})

test('macOS: the engine plays the sound and osascript shows the banner', () => {
  const { asset, command } = plan('macos', NOTE)

  expect(asset).toBe('sounds/bell.wav')
  expect(command?.argv[0]).toBe('osascript')
  expect(command?.argv.slice(-2)).toEqual(['Claude Code · my-app', 'Fixed the login bug.'])
})

test('macOS with notifications off: the sound alone', () => {
  expect(plan('macos', { ...NOTE, banner: false })).toEqual({ asset: 'sounds/bell.wav', command: undefined })
})

test('Windows: one PowerShell run shows the toast and plays the sound', () => {
  const { asset, command } = plan('windows', { ...NOTE, sound: 'sparkle' })

  expect(asset).toBeUndefined()
  expect(command?.argv[0]).toBe('powershell.exe')
  expect(command?.argv).toContain('-EncodedCommand')
  expect(command?.env).toEqual({
    HEADS_UP_TOAST: '1',
    HEADS_UP_TITLE: 'Claude Code · my-app',
    HEADS_UP_BODY: 'Fixed the login bug.',
    HEADS_UP_WAV: 'C:\\plugins\\heads-up\\sounds\\sparkle.wav',
  })
})

test('Windows with the sound off: the toast alone', () => {
  const { command } = plan('windows', { ...NOTE, sound: undefined })

  expect(command?.env?.HEADS_UP_TOAST).toBe('1')
  expect(command?.env?.HEADS_UP_WAV).toBe('')
})

test('the notification text is one clean line', () => {
  expect(summary(turn({ answer: '## **Done!** All `tests` pass' }))).toBe('Done! All tests pass')
  expect(summary(turn({ answer: '' }))).toBe('Done. Ready for your next message.')
  expect(summary(turn({ reason: 'error', answer: '' }))).toBe('Stopped on an error. Take a look.')
  expect(summary(turn({ answer: 'x'.repeat(300) })).length).toBe(140)
})

test('a sound option reads a known name, off, or falls back', () => {
  expect(pickSound('chime', 'bell')).toBe('chime')
  expect(pickSound('off', 'bell')).toBeUndefined()
  expect(pickSound('kazoo', 'bell')).toBe('bell')
  expect(pickSound(undefined, 'attention')).toBe('attention')
})
