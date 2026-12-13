import type { EngineInterface, PluginOptions, Register, SessionState, TurnCompleteInput } from 'claude-code'

export const SOUNDS = ['bell', 'chime', 'marimba', 'sparkle', 'attention'] as const
export type Sound = (typeof SOUNDS)[number]

const PREVIEW_CHARS = 140

const DECISION_QUIET_MS = 3000

// `dialog open` is left out: it is also a menu you opened yourself.
const DECISIONS: Partial<Record<NonNullable<SessionState['waitingFor']>, string>> = {
  'permission prompt': 'Needs your permission to continue.',
  'input needed': 'Needs your input to continue.',
  'goal proposal': 'Has a goal for you to approve.',
  'sandbox request': 'Wants to reach outside the sandbox. Approve or deny.',
  'worker request': 'A helper agent needs your permission.',
}

// Not `idle_prompt`: it comes a minute after Claude is done.
const PROMPT_NOTIFICATIONS = ['permission_prompt', 'elicitation_dialog']

// macOS: the title and body are passed as arguments, never spliced into the script.
const MAC_NOTIFY = [
  'on run argv',
  'display notification (item 2 of argv) with title (item 1 of argv)',
  'end run',
]

// Windows: the text and the sound's path arrive in environment variables, never
// spliced into the script.
const WINDOWS_SCRIPT = `
$ErrorActionPreference = 'Stop'
if ($env:HEADS_UP_TOAST -eq '1') {
  try {
    [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
    [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
    $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
    $xml.LoadXml("<toast><visual><binding template='ToastGeneric'><text/><text/></binding></visual><audio silent='true'/></toast>")
    $lines = $xml.GetElementsByTagName('text')
    $lines.Item(0).AppendChild($xml.CreateTextNode($env:HEADS_UP_TITLE)) | Out-Null
    $lines.Item(1).AppendChild($xml.CreateTextNode($env:HEADS_UP_BODY)) | Out-Null
    $app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
    [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($xml))
  } catch { [Console]::Error.WriteLine("toast failed: $_") }
}
if ($env:HEADS_UP_WAV) {
  (New-Object System.Media.SoundPlayer $env:HEADS_UP_WAV).PlaySync()
}
`

// -EncodedCommand takes the script as base64 of UTF-16LE, which avoids
// Windows command-line quoting entirely.
const encodePowerShell = (script: string) => {
  let bytes = ''
  for (let i = 0; i < script.length; i++) {
    const code = script.charCodeAt(i)
    bytes += String.fromCharCode(code & 0xff, code >> 8)
  }
  return btoa(bytes)
}
const WINDOWS_ENCODED = encodePowerShell(WINDOWS_SCRIPT)

export const pickSound = (value: PluginOptions[string] | undefined, fallback: Sound): Sound | undefined =>
  value === 'off' ? undefined : SOUNDS.find(s => s === value) ?? fallback

const folderName = (path: string) =>
  path.split(/[\\/]/).filter(Boolean).pop() ?? path

const oneLine = (text: string) => {
  const line = text
    .split('\n')
    .map(l => l.replace(/^[\s#>*\-+`|]+/, '').replace(/[*_`]/g, '').trim())
    .find(l => l.length > 0)
  if (line === undefined) return undefined
  return line.length > PREVIEW_CHARS ? `${line.slice(0, PREVIEW_CHARS - 1)}…` : line
}

export const summary = (e: TurnCompleteInput) => {
  if (e.reason === 'error') return 'Stopped on an error. Take a look.'
  if (e.reason === 'refusal') return 'Stopped without finishing. Take a look.'
  return oneLine(e.answer) ?? 'Done. Ready for your next message.'
}

type Platform = 'macos' | 'windows' | 'wsl' | 'linux' | 'unknown'
type Note = { title: string; body: string; sound?: Sound; banner: boolean; root: string }
type Command = { argv: string[]; env?: Record<string, string> }

export const plan = (platform: Platform | undefined, n: Note): { asset?: string; command?: Command } => {
  if (platform === 'windows') {
    // The engine has no player on Windows; PowerShell plays the sound.
    if (n.sound === undefined && !n.banner) return {}
    return {
      command: {
        argv: ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
          '-EncodedCommand', WINDOWS_ENCODED],
        env: {
          HEADS_UP_TOAST: n.banner ? '1' : '0',
          HEADS_UP_TITLE: n.title,
          HEADS_UP_BODY: n.body,
          HEADS_UP_WAV: n.sound ? `${n.root}\\sounds\\${n.sound}.wav` : '',
        },
      },
    }
  }
  return {
    asset: n.sound ? `sounds/${n.sound}.wav` : undefined,
    command: n.banner && platform === 'macos'
      ? { argv: ['osascript', ...MAC_NOTIFY.flatMap(l => ['-e', l]), n.title, n.body] }
      : undefined,
  }
}

const detectPlatform = async ($: EngineInterface) => {
  try {
    return (await $.session.info()).platform
  } catch {
    return undefined
  }
}

const announce = async ($: EngineInterface, body: string, sound: Sound | undefined, banner: boolean) => {
  if (sound === undefined && !banner) return
  const { asset, command } = plan(await detectPlatform($), {
    title: `Claude Code · ${folderName(await $.session.cwd())}`,
    body,
    sound,
    banner,
    root: $.plugin.root,
  })

  await Promise.all([
    asset ? $.audio.play({ asset }) : undefined,
    command ? $.process.run(command.argv, { env: command.env, timeoutMs: 20_000 }) : undefined,
  ])
}

type Settings = { doneSound?: Sound; decisionSound?: Sound; banner: boolean }

// Not awaited, so the turn and the prompt are never held up.
const fire = ($: EngineInterface, settings: Settings, body: string, sound: Sound | undefined) => {
  void announce($, body, sound, settings.banner).catch((err: unknown) =>
    $.ui.log(`heads-up: ${String(err)}`, { to: 'debug' }),
  )
}

// One prompt can be reported several ways (the question, then the wait it
// opens); alerts this close together count as one.
const decision = ($: EngineInterface, settings: Settings, last: { at: number }, body: string) => {
  const now = Date.now()
  if (now - last.at < DECISION_QUIET_MS) return
  last.at = now
  fire($, settings, body, settings.decisionSound)
}

// Every hook here only listens: if one ever fails, `.catch` lets the event go
// on as if the plugin weren't there (a call already passed on isn't run twice).
export const register: Register = (on, options) => {
  const settings: Settings = {
    doneSound: pickSound(options.doneSound, 'bell'),
    decisionSound: pickSound(options.decisionSound, 'attention'),
    banner: options.notification !== false,
  }
  const last = { at: -Infinity }

  // Skip interrupted turns: you're already at the keyboard.
  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined && !e.isAborted) fire($, settings, summary(e), settings.doneSound)
    return result
  })

  on('tool.call', { tool: 'AskUserQuestion' }, ($, e, next) => {
    const question = oneLine(e.questions[0]?.question ?? '')
    decision($, settings, last, question ? `Asks: ${question}` : 'Has a question for you.')
    return next(e)
  }).catch(($, e, next) => next(e))
  on('tool.call', { tool: 'ExitPlanMode' }, ($, e, next) => {
    decision($, settings, last, 'Has a plan ready for your approval.')
    return next(e)
  }).catch(($, e, next) => next(e))

  on('classic.Notification', async ($, e, next) => {
    const result = await next(e)
    if (PROMPT_NOTIFICATIONS.includes(e.notification_type)) {
      decision($, settings, last, oneLine(e.message) ?? 'Needs your permission to continue.')
    }
    return result
  }).catch(($, e, next) => next(e))

  // `session.state` is newer than some Claude Code versions, and naming an
  // event a version lacks would stop this whole plugin loading there; a
  // wildcard loads everywhere, and an older version simply never reports it.
  on('session.*', async ($, e, next) => {
    if (next.event !== 'session.state') return next(e)
    const result = await next(e)
    const { status, waitingFor } = e as SessionState
    const body = status === 'waiting' && waitingFor ? DECISIONS[waitingFor] : undefined
    if (body !== undefined) decision($, settings, last, body)
    return result
  }).catch(($, e, next) => next(e))
}
