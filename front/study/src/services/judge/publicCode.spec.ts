import { EditorView } from '@codemirror/view'
import { expect, it, vi } from 'vitest'
import { runCode } from './codeJudge'
import { createInlineCodeCompletion } from './inlineCodeCompletion'

vi.mock('../studyIdentity', () => ({ publicStudyMode: () => true }))

it('does not request execution or completion even when a public editor retains an enabled preference', async () => {
  const fetch = vi.fn().mockRejectedValue(new Error('unexpected request'))
  vi.stubGlobal('fetch', fetch)
  const completion = createInlineCodeCompletion({
    enabled: () => true, language: () => 'python', problem: () => '示例', onStatus: vi.fn(),
  })
  const editor = new EditorView({ extensions: [completion.extension] })
  try {
    await expect(runCode('python', 'print(5)', [])).rejects.toThrow('网页版')
    await expect(completion.request(editor)).resolves.toBe(false)
    expect(fetch).not.toHaveBeenCalled()
  } finally {
    editor.destroy()
    vi.unstubAllGlobals()
  }
})
