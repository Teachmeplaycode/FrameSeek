import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { SIZE, detectorInput, expressionInput, classify, locateFace } from '../src/expression/zoo.js'
import { MAX_CUES, createTimeline } from '../src/expression/timeline.js'
import { EXPRESSION_COMMAND, commandFor, expressionCommandInput } from '../src/lib/commands.js'
import { conversationTurns, exportItems } from '../src/lib/conversationTurns.js'

test('the local command matches complete slash commands and leaves ordinary questions alone', () => {
  assert.equal(commandFor(EXPRESSION_COMMAND).kind, 'skill')
  assert.equal(expressionCommandInput('/表情分析'), '')
  assert.equal(expressionCommandInput('/表情分析 01:20'), '01:20')
  assert.equal(expressionCommandInput('/表情分析：从 3 秒开始'), '从 3 秒开始')
  for (const question of ['表情分析', '怎么做表情分析？', '/表情分析师', '/GIF', '讲讲 /表情分析']) {
    assert.equal(expressionCommandInput(question), null)
  }
})

test('local expression markers do not create a pending note or export turn', () => {
  const messages = [
    { id: 1, role: 'user', command: EXPRESSION_COMMAND, text: '00:30' },
    { id: 2, role: 'assistant', manual: 'expression', time: 30, status: 'done' },
    { id: 3, role: 'user', text: '说了什么？', savedId: 1 },
    { id: 4, role: 'assistant', text: '普通回答', savedId: 2, status: 'done' },
  ]
  const [tool, answer] = conversationTurns(messages)
  assert.equal(tool.kind, 'expression')
  assert.equal(tool.selectable, false)
  assert.equal(answer.selectable, true)
  assert.deepEqual(exportItems(messages).map(turn => turn.key), [3])
})

test('OpenCV Zoo assets match pinned upstream LFS objects and the test clip is the licensed excerpt', () => {
  const expected = {
    'face_detection_yunet_2023mar.onnx': '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4',
    'facial_expression_recognition_mobilefacenet_2022july.onnx': '4f61307602fc089ce20488a31d4e4614e3c9753a7d6c41578c854858b183e1a9',
    'tears-of-steel.mp4': 'a52f70d09ff432d69533715cd0102f4fd09d12bf4ea1a62b1719f16b9c347598',
  }
  for (const [file, hash] of Object.entries(expected)) {
    const folder = file.endsWith('.mp4') ? '../e2e/fixtures/' : '../public/expression/'
    const bytes = readFileSync(new URL(folder + file, import.meta.url))
    assert.equal(createHash('sha256').update(bytes).digest('hex'), hash)
  }
})

test('the detector consumes padded BGR and the expression classifier consumes aligned RGB in [-1,1]', () => {
  const data = new Uint8ClampedArray(224 * 224 * 4)
  // Translate and scale the five canonical landmarks. A pixel at (100, 100)
  // should then map to (50, 50) in the aligned crop.
  data.set([255, 0, 128, 255], (100 * 224 + 100) * 4)
  const image = { data, width: 224, height: 224 }
  const bgr = detectorInput(image)
  const at = 100 * SIZE + 100
  assert.equal(bgr[at], 128)
  assert.equal(bgr[at + SIZE ** 2], 0)
  assert.equal(bgr[at + SIZE ** 2 * 2], 255)
  assert.equal(bgr.at(-1), 0)
  const points = [[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]]
  const rgb = expressionInput(image, points.map(([x, y]) => [2*x, 2*y]))
  const dest = 50 * 112 + 50
  assert.equal(rgb[dest], 1)
  assert.equal(rgb[dest + 112 ** 2], -1)
  assert.ok(Math.abs(rgb[dest + 112 ** 2 * 2] - 1/255) < 0.0001)
})

function detections(boxes) {
  const outputs = {}
  for (const stride of [8, 16, 32]) {
    for (const key of ['cls', 'obj', 'bbox', 'kps']) outputs[key + '_' + stride] = { data: [] }
  }
  boxes.forEach(([cx, cy, size = 100, score = .9], i) => {
    outputs.cls_8.data.push(score)
    outputs.obj_8.data.push(score)
    outputs.bbox_8.data.push(cx / 8 - i, cy / 8, Math.log(size / 8), Math.log(size / 8))
    for (const [dx, dy] of [[-17,-12], [17,-12], [0,0], [-14,18], [14,18]]) {
      outputs.kps_8.data.push((cx + dx) / 8 - i, (cy + dy) / 8)
    }
  })
  return locateFace(outputs, 640, 360)
}
test('overlapping boxes count once, padding is ignored, and weak or multiple detections abstain', () => {
  assert.equal(detections([]).status, 'absent')
  assert.equal(detections([[120, 120, 100, .55]]).status, 'absent')
  assert.equal(detections([[200, 480]]).status, 'absent')
  assert.equal(detections([[120, 120, 30]]).status, 'unclear')
  assert.equal(detections([[2, 60]]).status, 'unclear')
  assert.equal(detections([[120, 120], [122, 120]]).points.length, 5)
  assert.equal(detections([[120, 120], [410, 170]]).status, 'multiple')
})

test('only decisive finite logits yield a label, never a confidence percentage', () => {
  assert.deepEqual(classify(new Float32Array([-1, 0, 0, 9, -1, 0, 1])), { status: 'detected', label: 'happy' })
  assert.equal(classify([1000, 0, 0, 1000, 0, 0, 0]).status, 'uncertain')
  assert.equal(classify([NaN, 0, 0, 0, 0, 0, 0]).status, 'uncertain')
  assert.equal(classify([]).status, 'uncertain')
})

function play(timeline, label, ...times) {
  for (const time of times) timeline.observe({ status: 'detected', label }, time)
}

test('flicker, still frames, missing faces and seeks cannot manufacture a transition', () => {
  const t = createTimeline()
  play(t, 'happy', 0, 0.2, 0.2)
  t.observe({ status: 'absent' }, .4)
  play(t, 'happy', .6, .8)
  t.reset()
  play(t, 'happy', 5, 5.2)
  t.observe({ status: 'detected', label: 'happy' }, 5.4, true)
  play(t, 'sad', 6, 8, 8.2)
  assert.deepEqual(t.cues(), [])
  play(t, 'neutral', 8.4, 8.6, 8.8, 9)
  play(t, 'happy', 9.2, 9.4, 9.6)
  assert.deepEqual(t.cues(), [{ label: 'neutral', time: 8.4, end: 9 }, { label: 'happy', time: 9.2, end: 9.6 }])
})

test('a replay reuses the existing interval and a backward seek keeps cues chronological', () => {
  const t = createTimeline()
  play(t, 'happy', 10, 10.2, 10.4, 10.6, 10.8, 11)
  t.reset()
  play(t, 'happy', 10.1, 10.3, 10.5, 10.7)
  play(t, 'neutral', 2, 2.2, 2.4)
  assert.deepEqual(t.cues(), [{ label: 'neutral', time: 2, end: 2.4 }, { label: 'happy', time: 10, end: 11 }])
})

test('even a long video retains only a bounded set of timestamp/label intervals', () => {
  const t = createTimeline()
  for (let i = 0; i <= MAX_CUES; i++) play(t, 'neutral', i * 5, i * 5 + .2, i * 5 + .4)
  assert.equal(t.cues().length, MAX_CUES)
  assert.deepEqual(t.cues()[0], { time: 5, end: 5.4, label: 'neutral' })
})
