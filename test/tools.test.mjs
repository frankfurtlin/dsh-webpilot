/**
 * The text projection of `webpilot_snapshot` (`formatSnapshot`). The model
 * reads this text, not the JSON, so the window math ("…还有 N 个未列出"),
 * the element line shape and the truncation notice are part of the contract.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { defineTools, formatSnapshot, formatSnapshotDiff } from '../lib/tools.js'
import { HumanBroker } from '../lib/human.js'

const element = (overrides) => ({ index: 1, tag: 'button', label: 'Save', ...overrides })

test('the inventory says which window of how many elements it shows', () => {
  const text = formatSnapshot({
    title: 'Checkout',
    url: 'https://shop.test/cart',
    total: 200,
    offset: 80,
    elements: [element({ index: 81 }), element({ index: 82 }), element({ index: 83 })],
    text: '',
  })
  assert.match(text, /^Checkout\nhttps:\/\/shop\.test\/cart\n/)
  assert.match(text, /可交互元素 \(3 个，窗口 81-83 \/ 共 200 个，还有 117 个未列出（webpilot_snapshot offset=83 看下一页）\):/)
})

test('a capped inventory says the page holds more than the indexed refs', () => {
  const text = formatSnapshot({
    total: 1200,
    indexed: 800,
    capped: true,
    offset: 0,
    elements: [element({ index: 1 }), element({ index: 2 })],
  })
  assert.match(text, /可交互元素 \(2 个，窗口 1-2 \/ 已编号 800 个，页面共 1200 个（超出部分请滚动或缩小范围再看）\):/)
  // 不能建议一个到不了的 offset：第 801 个元素根本没有 ref。
  assert.doesNotMatch(text, /offset=2\b/)
})

test('a complete inventory just says how many there are', () => {
  const text = formatSnapshot({ total: 2, elements: [element({ index: 1 }), element({ index: 2 })] })
  assert.match(text, /可交互元素 \(2 个，共 2 个\):/)
  assert.doesNotMatch(text, /未列出/)
})

test('an element line carries ref, tag, type, label, value and state', () => {
  const text = formatSnapshot({
    total: 2,
    elements: [
      element({ index: 12, tag: 'input', type: 'email', label: 'Email', value: 'a@b.test' }),
      element({ index: 13, label: 'Delete', disabled: true }),
    ],
  })
  assert.match(text, /  \[12\] <input> type=email "Email" 值="a@b\.test"/)
  assert.match(text, /  \[13\] <button> "Delete" \(disabled\)/)
})

test('an element inside a cross-origin frame is marked with its frame', () => {
  const text = formatSnapshot({ total: 1, elements: [element({ index: 6, label: 'Pay', frame: 'A1B2C3D4' })] })
  assert.match(text, /\[6\] <button> "Pay" \(帧 A1B2C3D4\)/)
})

test('a long link is shortened but still identifiable', () => {
  const href = `https://shop.test/${'x'.repeat(120)}`
  const text = formatSnapshot({ total: 1, elements: [element({ index: 3, tag: 'a', label: 'Docs', href })] })
  const line = text.split('\n').find((candidate) => candidate.includes('[3]'))
  assert.match(line, /→ https:\/\/shop\.test\/x{85,}/)
  assert.ok(line.trimEnd().endsWith('…'), line)
  assert.ok(line.length < href.length + 30, `${line.length}`)
})

test('truncated page text says so, complete text does not', () => {
  const truncated = formatSnapshot({ total: 0, text: 'abc', textTotal: 100 })
  assert.match(truncated, /页面正文（已截断：全文 100 字，这里 3 字）:\nabc/)

  const complete = formatSnapshot({ total: 0, text: 'abc' })
  assert.match(complete, /页面正文:\nabc/)
  assert.doesNotMatch(complete, /已截断/)
})

test('an unreadable cross-origin frame is reported as a blind spot', () => {
  const text = formatSnapshot({
    total: 0,
    frames: { readable: 2, unreadable: 1, crossOrigin: ['data:text/html,<button>X</button>'] },
    text: 'hello',
  })
  assert.match(text, /注意：页面里还有 1 个跨域 iframe，里面的内容这里读不到（data:text\/html,<button>X<\/button>）/)
  assert.match(text, /webpilot_screenshot/)

  // 全部可读时不该出现这条噪音。
  const quiet = formatSnapshot({ total: 1, frames: { readable: 2, unreadable: 0, crossOrigin: [] }, elements: [element({})] })
  assert.doesNotMatch(quiet, /跨域/)
})

test('an empty snapshot renders nothing instead of a stub header', () => {
  assert.equal(formatSnapshot({}), '')
  assert.equal(formatSnapshot({ elements: [], text: '' }), '')
})

test('a diff snapshot renders only added, changed and removed state', () => {
  const text = formatSnapshotDiff({
    title: 'Checkout',
    url: 'https://shop.test/cart',
    diff: {
      sinceMs: 100,
      elements: {
        added: [{ index: 4, tag: 'button', label: 'Pay' }],
        changed: [{ index: 2, tag: 'input', label: 'Email', value: 'new@test', changedFields: ['value'] }],
        removed: [{ index: 3, tag: 'button', label: 'Old' }],
        unchanged: 7,
        addedTotal: 1,
        changedTotal: 1,
        removedTotal: 1,
      },
      text: {
        changed: true,
        available: true,
        added: ['Payment received'],
        removed: ['Awaiting payment'],
        addedTotal: 1,
        removedTotal: 1,
      },
      unchanged: false,
    },
  })
  assert.match(text, /相对上次快照：新增元素 1，变更 1，移除 1/)
  assert.match(text, /\[4\] <button> "Pay"/)
  assert.match(text, /\[2\] <input> "Email" 值="new@test".*改: value/)
  assert.match(text, /\[3\] <button> "Old"/)
  assert.match(text, /\+ Payment received/)
  assert.match(text, /- Awaiting payment/)
  assert.doesNotMatch(text, /未变化/)

  const unchanged = formatSnapshotDiff({
    title: 'Checkout',
    url: 'https://shop.test/cart',
    diff: {
      sinceMs: 5,
      elements: { added: [], changed: [], removed: [], unchanged: 12 },
      text: { changed: false, available: true, added: [], removed: [] },
      unchanged: true,
    },
  })
  assert.match(unchanged, /无可见变化/)
})

const makeTools = (manager, { config = {}, getPanelState, getPresetId, human = new HumanBroker({ onEvent: () => {} }) } = {}) => {
  const list = defineTools({
    manager,
    human,
    hub: { pushState: async () => {}, sync: async () => {} },
    config: { askHumanTimeoutSeconds: 30, actionReceipts: 'off', ...config },
    getAttachments: () => undefined,
    logger: undefined,
    getPanelState,
    getPresetId,
  })
  return { tools: new Map(list.map((tool) => [tool.name, tool])), human }
}

test('eval policy overrides resolve by session and by preset before asking a human', async () => {
  const manager = { evaluate: async () => ({ answer: 42 }) }
  const base = { evalPolicy: 'ask', evalApprovalGraceMs: 0 }

  const bySession = makeTools(manager, {
    config: { ...base, overrides: { sessions: { s1: { evalPolicy: 'deny' } } } },
  })
  await assert.rejects(
    bySession.tools.get('webpilot_eval').execute({ expression: '1+1' }, { agent: { id: 's1' } }),
    /关闭了 webpilot_eval/,
  )

  const byPreset = makeTools(manager, {
    config: { ...base, overrides: { presets: { scheduled: { evalPolicy: 'allow' } } } },
    getPresetId: () => 'scheduled',
  })
  const allowed = await byPreset.tools.get('webpilot_eval').execute({ expression: '1+1' }, { agent: { id: 's2' } })
  assert.deepEqual(allowed, { answer: 42 })
})

test('eval fails fast when no panel is connected for this session', async () => {
  let evaluates = 0
  const manager = { evaluate: async () => { evaluates += 1; return 1 } }
  const { tools } = makeTools(manager, {
    config: { evalPolicy: 'ask', evalApprovalGraceMs: 0, evalApprovalTimeoutSeconds: 15 },
    getPanelState: () => ({ available: true, connections: 0, watching: 0 }),
  })
  const started = Date.now()
  await assert.rejects(
    tools.get('webpilot_eval').execute({ expression: '1+1' }, { agent: { id: 's' } }),
    /没有打开本会话的 WebPilot 面板/,
  )
  assert.ok(Date.now() - started < 1_000, 'a no-panel eval must not wait for the approval window')
  assert.equal(evaluates, 0)
})

test('a later deny override beats an approval already granted in the session', async () => {
  const overrides = {}
  const config = { evalPolicy: 'ask', evalApprovalGraceMs: 0, evalApprovalTimeoutSeconds: 15, overrides }
  let asks = 0
  const human = { ask: async () => { asks += 1; return { status: 'done' } } }
  const { tools } = makeTools({ evaluate: async () => 42 }, {
    config,
    human,
    getPanelState: () => ({ available: true, connections: 1, watching: 1 }),
  })
  const first = await tools.get('webpilot_eval').execute({ expression: '1+1' }, { agent: { id: 's' } })
  assert.equal(first, 42)
  assert.equal(asks, 1)
  // The tool suite keeps a shallow copy of config, so mutate the shared
  // overrides object instead of replacing the property.
  overrides.sessions = { s: { evalPolicy: 'deny' } }
  await assert.rejects(
    tools.get('webpilot_eval').execute({ expression: '1+1' }, { agent: { id: 's' } }),
    /关闭了 webpilot_eval/,
  )
  assert.equal(asks, 1)
})

test('eval waits out a short panel grace period and reports an approval timeout', async () => {
  const started = Date.now()
  const result = await makeTools({ evaluate: async () => 7 }, {
    config: { evalPolicy: 'ask', evalApprovalGraceMs: 1_500, evalApprovalTimeoutSeconds: 5 },
    human: { ask: async () => ({ status: 'done' }) },
    getPanelState: () => {
      const connections = Date.now() - started > 200 ? 1 : 0
      return { available: true, connections, watching: connections }
    },
  }).tools.get('webpilot_eval').execute({ expression: '1+1' }, { agent: { id: 's' } })
  assert.equal(result, 7)

  await assert.rejects(
    makeTools({ evaluate: async () => 7 }, {
      config: { evalPolicy: 'ask', evalApprovalGraceMs: 0, evalApprovalTimeoutSeconds: 5 },
      human: { ask: async () => ({ status: 'timeout' }) },
      getPanelState: () => ({ available: true, connections: 1, watching: 1 }),
    }).tools.get('webpilot_eval').execute({ expression: '1+1' }, { agent: { id: 't' } }),
    /没有在 5 秒内批准/,
  )
})

test('action receipts attach a compact state when enabled and skip snapshots when off', async () => {
  let snapshots = 0
  let lastOptions
  const manager = {
    click: async (_sessionId, index) => ({ index, changed: true, x: 10, y: 20 }),
    snapshot: async (_sessionId, options) => {
      snapshots += 1
      lastOptions = options
      return { url: 'https://shop.test', title: 'Shop', diff: { unchanged: true, elements: {}, text: {} } }
    },
  }
  const off = makeTools(manager)
  const clicked = await off.tools.get('webpilot_click').execute({ index: 7 }, { agent: { id: 's' } })
  assert.equal(clicked.state, undefined)
  assert.equal(snapshots, 0)

  const compact = makeTools(manager, { config: { actionReceipts: 'compact' } })
  const withState = await compact.tools.get('webpilot_click').execute({ index: 7 }, { agent: { id: 's' } })
  assert.equal(snapshots, 1)
  assert.deepEqual(withState.state, { url: 'https://shop.test', title: 'Shop', unchanged: true })
  assert.equal(lastOptions.track, false, 'a receipt snapshot must not replace the model-visible diff baseline')
})

test('batch runs allowed actions in order and stops on the first error unless told otherwise', async () => {
  const calls = []
  const manager = {
    click: async (_sessionId, index) => {
      calls.push(`click:${index}`)
      if (index === 2) throw new Error('blocked by overlay')
      return { index, changed: true }
    },
    waitFor: async (_sessionId, options) => {
      calls.push('wait')
      return { matched: true, selector: options.selector }
    },
  }
  const { tools } = makeTools(manager)
  const batch = tools.get('webpilot_batch')
  const stopped = await batch.execute({
    steps: [{ tool: 'click', args: { index: 1 } }, { tool: 'click', args: { index: 2 } }, { tool: 'wait', args: { selector: '#x' } }],
  }, { agent: { id: 's' } })
  assert.equal(stopped.ok, false)
  assert.equal(stopped.ran, 2)
  assert.equal(stopped.stoppedEarly, true)
  assert.match(stopped.results[1].error, /blocked by overlay/)
  assert.deepEqual(calls, ['click:1', 'click:2'])

  calls.length = 0
  const continued = await batch.execute({
    steps: [{ tool: 'click', args: { index: 1 } }, { tool: 'wait', args: { selector: '#x' } }],
  }, { agent: { id: 's' } })
  assert.equal(continued.ok, true)
  assert.equal(continued.ran, 2)
  assert.deepEqual(calls, ['click:1', 'wait'])
})

test('batch rejects actions that could navigate or execute code', async () => {
  const manager = { evaluate: async () => 1 }
  const { tools } = makeTools(manager)
  const result = await tools.get('webpilot_batch').execute({
    steps: [{ tool: 'eval', args: { expression: 'document.cookie' } }, { tool: 'click', args: { index: 1 } }],
  }, { agent: { id: 's' } })
  assert.equal(result.ok, false)
  assert.equal(result.ran, 1)
  assert.match(result.results[0].error, /unsupported batch tool/)
})

test('batch collapses action receipts into one final state instead of one snapshot per step', async () => {
  let snapshots = 0
  const manager = {
    session: () => ({ id: 's' }),
    click: async (_sessionId, index) => ({ index, changed: true }),
    snapshot: async () => {
      snapshots += 1
      return { url: 'https://shop.test', title: 'Shop', diff: { unchanged: true, elements: {}, text: {} } }
    },
  }
  const { tools } = makeTools(manager, { config: { actionReceipts: 'compact' } })
  const result = await tools.get('webpilot_batch').execute({
    steps: [{ tool: 'click', args: { index: 1 } }, { tool: 'click', args: { index: 2 } }],
  }, { agent: { id: 's' } })
  assert.equal(result.ok, true)
  assert.equal(result.results[0].result.state, undefined)
  assert.equal(result.results[1].result.state, undefined)
  assert.equal(result.state?.unchanged, true)
  assert.equal(snapshots, 1)
})

test('the tool suite includes the new batch and diagnostics tools', () => {
  const { tools } = makeTools({})
  assert.ok(tools.has('webpilot_batch'))
  assert.ok(tools.has('webpilot_diagnostics'))
  assert.ok(tools.has('webpilot_snapshot'))
})

test('the published tool schema stays compact while carrying 19 tools', () => {
  const { tools } = makeTools({})
  let total = 0
  let descriptions = 0
  for (const tool of tools.values()) {
    total += JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }).length
    descriptions += tool.description.length
  }
  assert.equal(tools.size, 19)
  assert.ok(descriptions < 5_000, `descriptions=${descriptions}`)
  assert.ok(total < 13_000, `schema=${total}`)
})
