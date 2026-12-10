import { expect, mock, test } from 'claude-code/testing'

const SCANNED = [
  {
    id: 'older',
    cwd: '/home/t/code/backend',
    customTitle: null,
    aiTitle: 'Fix login',
    firstPrompt: 'oprav prihlaseni',
    lastPrompt: null,
    lastDoneAt: '2026-10-01T10:00:00.000Z',
    resumeDir: '/home/t/code/_workspaces/backend/backend-42-login',
    origin: '/home/t/code/backend',
  },
  {
    id: 'newer',
    cwd: '/home/t/code/shop.example.com',
    customTitle: 'Školení nových kolegů',
    aiTitle: null,
    firstPrompt: 'priprav osnovu',
    lastPrompt: 'dopln agendu',
    lastDoneAt: '2026-10-19T10:00:00.000Z',
    resumeDir: '/home/t/code/shop.example.com',
    origin: '/home/t/code/shop.example.com',
  },
]

const PANE_PROPS = {
  title: 'Sessions',
  isFocused: true,
  bodyColumns: 100,
  placement: 'dock' as const,
  scroll: { offset: 0, bodyRows: 30 },
  view: {},
}

test('the overview lists sessions newest first and searches without diacritics', async ($, on) => {
  mock.store(on)
  mock.clock(on)
  mock.env(on, { HOME: '/home/t' })
  on('process.run', () => ({
    value: { exitCode: 0, stdout: JSON.stringify(SCANNED), stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
  }))
  on('ui.open', () => ({ value: { isPlaced: true as const } }))
  on('fs.exists', () => ({ value: false }))

  await $.command.run({
    command: 'sessions',
    args: '',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: true, columns: 160 },
  })
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({
      plugin: 'session-names',
      surface,
      component: 'Pane',
      requestId: 'sessions',
      props: PANE_PROPS,
    })
    // The first Button switches to the projects; the sessions follow, newest first.
    const [toProjects, first] = await ui.findAll({ type: 'Button' })
    expect(toProjects?.text).toBe('Project: all › (↑ Enter)')
    expect(first?.key).toBe('newer')
    // A worktree of backend is tagged by the repository it comes from, not its own folder.
    expect(await ui.find({ type: 'Text', text: /\[BACKEND\]/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /\[SHOP\]/ })).toBeDefined()

    await ui.input({ key: 'q', text: 'skoleni', kind: 'change' })
    expect((await ui.find({ key: 'newer' }))).toBeDefined()
    expect((await ui.find({ key: 'older' }))).toBeUndefined()
    expect((await ui.find({ type: 'Text', text: /1 of 2 sessions/ }))).toBeDefined()

    await ui.input({ key: 'q', text: 'backend', kind: 'change' })
    expect(await ui.find({ key: 'older' })).toBeDefined()
    expect(await ui.find({ key: 'newer' })).toBeUndefined()

    // A tag typed as the list shows it, in any case, picks that project's sessions.
    await ui.input({ key: 'q', text: '[shop]', kind: 'change' })
    expect(await ui.find({ key: 'newer' })).toBeDefined()
    expect(await ui.find({ key: 'older' })).toBeUndefined()
    await ui.input({ key: 'q', text: '[Back', kind: 'change' })
    expect(await ui.find({ key: 'older' })).toBeDefined()
    expect(await ui.find({ key: 'newer' })).toBeUndefined()

    await ui.input({ key: 'q', text: '', kind: 'change' })
    await ui.unmount()
  }
})

test('the projects list picks one project and shows only its sessions', async ($, on) => {
  mock.store(on)
  mock.clock(on)
  mock.env(on, { HOME: '/home/t' })
  // A shop session that mentions the backend tag must not show under [BACKEND].
  const mention = {
    ...SCANNED[1]!,
    id: 'mention',
    customTitle: 'Notes',
    lastPrompt: 'compare with [backend]',
    lastDoneAt: '2026-10-10T10:00:00.000Z',
  }
  on('process.run', () => ({
    value: {
      exitCode: 0,
      stdout: JSON.stringify([...SCANNED, mention]),
      stderr: '',
      isStdoutTruncated: false,
      isStderrTruncated: false,
    },
  }))
  on('ui.open', () => ({ value: { isPlaced: true as const } }))
  on('fs.exists', () => ({ value: false }))

  await $.command.run({
    command: 'sessions',
    args: '',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: true, columns: 160 },
  })
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({
      plugin: 'session-names',
      surface,
      component: 'Pane',
      requestId: 'sessions',
      props: PANE_PROPS,
    })

    await ui.press({ key: 'to-projects' })
    expect(await ui.find({ type: 'Text', text: /2 of 2 projects/ })).toBeDefined()
    // Newest activity first, with the folder that tells an unknown tag apart.
    const keys = (await ui.findAll({ type: 'Button' })).map(b => b.key)
    expect(keys).toEqual(['to-sessions', 'project:', 'project:SHOP', 'project:BACKEND'])
    expect((await ui.find({ key: 'project:BACKEND' }))?.text).toMatch(/\[BACKEND\] +~\/code\/backend · 1 session$/)

    // The search here looks at the tag and the folder.
    await ui.input({ key: 'pq', text: 'code/back', kind: 'change' })
    expect(await ui.find({ key: 'project:BACKEND' })).toBeDefined()
    expect(await ui.find({ key: 'project:SHOP' })).toBeUndefined()

    await ui.press({ key: 'project:BACKEND' })
    expect(await ui.find({ key: 'older' })).toBeDefined()
    expect(await ui.find({ key: 'newer' })).toBeUndefined()
    expect(await ui.find({ key: 'mention' })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /1 of 1 sessions/ })).toBeDefined()
    expect((await ui.find({ key: 'to-projects' }))?.text).toBe('Project: [BACKEND] ~/code/backend › (↑ Enter)')

    // All projects, the first row of the list, shows every session again.
    await ui.press({ key: 'to-projects' })
    await ui.press({ key: 'project:' })
    expect(await ui.find({ type: 'Text', text: /3 of 3 sessions/ })).toBeDefined()
    expect(await ui.find({ key: 'mention' })).toBeDefined()
    await ui.unmount()
  }
})

test('/autoname now renames the session from the conversation', async ($, on) => {
  mock.store(on)
  const clock = mock.clock(on)
  const renamed: string[] = []
  on('session.id', () => ({ value: 'abc' }))
  on('session.turns', () => ({ value: 5 }))
  on('session.messages', () => ({
    value: [
      { role: 'user' as const, text: 'ahoj, pomoz mi s dockerem', toolUses: [] },
      { role: 'assistant' as const, text: 'Jasně.', toolUses: [] },
      { role: 'user' as const, text: 'vlastně nasaď plugin do stagingu', toolUses: [] },
    ],
  }))
  on('model.complete', ($, e) => {
    expect(e.prompt).toContain('nasaď plugin')
    return {
      value: {
        isAnswered: true as const,
        text: '```json\n{"title": "Nasazení pluginu do stagingu.", "summary": "Plugin nasazen."}\n```',
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    }
  })
  on('command.run', { command: 'rename' }, ($, e) => {
    renamed.push(e.args)
    return { text: `Session renamed to: ${e.args}` }
  })

  const run = await $.command.run({
    command: 'autoname',
    args: 'now',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: true, columns: 160 },
  })

  expect(run.text).toBe('Session named: Nasazení pluginu do stagingu')
  await clock.advance(1)
  expect(renamed).toEqual(['Nasazení pluginu do stagingu'])
})

test('projects without a tag get one from the model, kept for later', async ($, on) => {
  mock.store(on)
  const clock = mock.clock(on)
  mock.env(on, { HOME: '/home/t' })
  on('process.run', () => ({
    value: { exitCode: 0, stdout: JSON.stringify(SCANNED), stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
  }))
  on('ui.open', () => ({ value: { isPlaced: true as const } }))
  on('fs.exists', () => ({ value: false }))
  let asked = 0
  on('model.complete', () => {
    asked += 1
    return {
      value: {
        isAnswered: true as const,
        // Lower case is accepted, and a clash is resolved: the second BE becomes BE2.
        text: JSON.stringify({ '/home/t/code/backend': 'be', '/home/t/code/shop.example.com': 'BE' }),
        usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
    }
  })
  const open = () =>
    $.command.run({
      command: 'sessions',
      args: '',
      origin: { kind: 'composer' },
      presentation: { isFullscreen: true, columns: 160 },
    })

  await open()
  await clock.advance(1)
  const ui = await $.ui.mount({
    plugin: 'session-names',
    surface: 'terminal',
    component: 'Pane',
    requestId: 'sessions',
    props: PANE_PROPS,
  })
  expect(await ui.find({ type: 'Text', text: /\[BE\]/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /\[BE2\]/ })).toBeDefined()
  await ui.unmount()

  // The tags are kept: opening the overview again asks the model nothing.
  await open()
  await clock.advance(1)
  expect(asked).toBe(1)
})

const OS = (stdout: string) => ({
  value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
})

test('started by cs, Enter hands the session to the shell and quits', async ($, on) => {
  mock.store(on)
  const clock = mock.clock(on)
  mock.env(on, { HOME: '/home/t', SESSION_NAMES_PICK: '/tmp/claude-cs.abc' })
  on('session.turns', () => ({ value: 0 }))
  on('process.run', () => OS(JSON.stringify(SCANNED)))
  on('ui.open', () => ({ value: { isPlaced: true as const } }))
  on('fs.exists', () => ({ value: false }))
  const written: string[][] = []
  on('fs.write', ($, e) => {
    written.push([e.path, e.text])
    return { value: undefined }
  })
  const ran: string[] = []
  on('command.run', { command: 'exit' }, ($, e) => {
    ran.push(e.command)
    return { text: '' }
  })

  await $.command.run({
    command: 'sessions',
    args: '',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: true, columns: 160 },
  })
  const ui = await $.ui.mount({
    plugin: 'session-names',
    surface: 'terminal',
    component: 'Pane',
    requestId: 'sessions',
    props: PANE_PROPS,
  })
  expect(await ui.find({ type: 'Text', text: /Enter resumes it here/ })).toBeDefined()

  await $.ui.press({ plugin: 'session-names', key: 'older' })
  await clock.advance(1)
  expect(written).toEqual([['/tmp/claude-cs.abc', 'older /home/t/code/_workspaces/backend/backend-42-login\n']])
  expect(ran).toEqual(['exit'])
  await ui.unmount()
})

test('/install-cs adds cs to the shell startup file once and removes it again', async ($, on) => {
  mock.env(on, { HOME: '/home/t', SHELL: '/usr/bin/bash' })
  on('process.run', () => OS('Linux\n'))
  let rc = 'alias ll="ls -l"\n'
  on('fs.exists', () => ({ value: true }))
  on('fs.read', () => ({ value: rc }))
  on('fs.write', ($, e) => {
    expect(e.path).toBe('/home/t/.bashrc')
    rc = e.text
    return { value: undefined }
  })
  const run = (args: string) =>
    $.command.run({
      command: 'install-cs',
      args,
      origin: { kind: 'composer' },
      presentation: { isFullscreen: true, columns: 160 },
    })

  expect((await run('')).text).toContain('cs installed in /home/t/.bashrc')
  expect(rc.startsWith('alias ll="ls -l"\n\n# >>> session-names: cs >>>\n')).toBe(true)
  expect(rc).toContain('\ncs() {\n')
  expect(rc.endsWith('# <<< session-names: cs <<<\n')).toBe(true)

  // Installing again replaces the block instead of adding a second one.
  const once = rc
  await run('')
  expect(rc).toBe(once)

  expect((await run('remove')).text).toContain('cs removed from /home/t/.bashrc')
  expect(rc).toBe('alias ll="ls -l"\n')
})

test('/install-cs picks .bash_profile on macOS and .zshrc for zsh', async ($, on) => {
  const env: Record<string, string> = { HOME: '/Users/t', SHELL: '/bin/bash' }
  on('env.get', ($, e) => ({ value: env[e.name] }))
  on('process.run', () => OS('Darwin\n'))
  on('fs.exists', () => ({ value: false }))
  const paths: string[] = []
  on('fs.write', ($, e) => {
    paths.push(e.path)
    return { value: undefined }
  })
  const run = () =>
    $.command.run({
      command: 'install-cs',
      args: '',
      origin: { kind: 'composer' },
      presentation: { isFullscreen: true, columns: 160 },
    })

  await run()
  env.SHELL = '/bin/zsh'
  await run()
  expect(paths).toEqual(['/Users/t/.bash_profile', '/Users/t/.zshrc'])
})
