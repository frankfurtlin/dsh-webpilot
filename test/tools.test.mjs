/**
 * The text projection of `webpilot_snapshot` (`formatSnapshot`). The model
 * reads this text, not the JSON, so the window math ("…还有 N 个未列出"),
 * the element line shape and the truncation notice are part of the contract.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { formatSnapshot } from '../lib/tools.js'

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
