/**
 * The pure half of the effect layer (`lib/fx.js`): pacing policy and the box
 * filtering that decides what the panel is allowed to scan. No Chrome, no
 * panel — this is what keeps a bad config or an off-screen element from
 * turning into a wrong animation.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEFAULT_EFFECT_LEAD_MS,
  effectsEnabled,
  effectLeadMs,
  normalizeBox,
  onScreen,
  readBoxes,
} from '../lib/fx.js'

const viewport = { width: 1000, height: 800 }

test('effects are on unless the config switches them off', () => {
  assert.equal(effectsEnabled({}), true)
  assert.equal(effectsEnabled({ effects: true }), true)
  assert.equal(effectsEnabled({ effects: false }), false)
})

test('the effect lead degrades to zero instead of hanging an action', () => {
  assert.equal(effectLeadMs({}), DEFAULT_EFFECT_LEAD_MS)
  assert.equal(effectLeadMs({ effects: false, effectLeadMs: 500 }), 0)
  assert.equal(effectLeadMs({ effectLeadMs: -1 }), 0)
  assert.equal(effectLeadMs({ effectLeadMs: 'nonsense' }), 0)
  // 配成天文数字也只允许一小段动画，不能把动作挂住。
  assert.ok(effectLeadMs({ effectLeadMs: 600_000 }) <= 5_000)
})

test('normalizeBox rounds to whole CSS pixels and clamps unusable sizes', () => {
  assert.deepEqual(normalizeBox({ x: 10.4, y: 20.6, w: 100.5, h: 30.2 }), { x: 10, y: 21, w: 101, h: 30 })
  assert.deepEqual(normalizeBox({ x: 1, y: 2, width: 3, height: 4 }), { x: 1, y: 2, w: 3, h: 4 })
  assert.deepEqual(normalizeBox({ x: 0, y: 0, w: -20, h: -5 }), { x: 0, y: 0, w: 0, h: 0 })
  assert.equal(normalizeBox({ x: Number.NaN, y: 0, w: 1, h: 1 }), undefined)
  assert.equal(normalizeBox(null), undefined)
})

test('onScreen requires a real intersection with the viewport', () => {
  assert.equal(onScreen({ x: 0, y: 0, w: 10, h: 10 }, viewport), true)
  assert.equal(onScreen({ x: 995, y: 795, w: 10, h: 10 }, viewport), true)
  assert.equal(onScreen({ x: 1001, y: 0, w: 10, h: 10 }, viewport), false)
  assert.equal(onScreen({ x: 0, y: 0, w: 0, h: 10 }, viewport), false)
  assert.equal(onScreen(undefined, viewport), false)
  assert.equal(onScreen({ x: 0, y: 0, w: 10, h: 10 }, undefined), false)
})

test('readBoxes tags element and text boxes and drops what the human cannot see', () => {
  const boxes = readBoxes({
    elements: [
      { box: { x: 10, y: 10, w: 100, h: 40 } },
      { box: { x: 5000, y: 10, w: 100, h: 40 } },
      { box: { x: 20, y: 20, w: 0, h: 40 } },
    ],
    blocks: [{ x: 30, y: 300, w: 200, h: 20 }],
    viewport,
  })
  assert.deepEqual(boxes.map((box) => box.kind), ['element', 'text'])
  assert.deepEqual(boxes[0], { x: 10, y: 10, w: 100, h: 40, kind: 'element' })
  assert.deepEqual(boxes[1], { x: 30, y: 300, w: 200, h: 20, kind: 'text' })
})
