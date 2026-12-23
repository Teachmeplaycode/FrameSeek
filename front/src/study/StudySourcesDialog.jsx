import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  deleteStudySourcePack,
  importStudyAnki,
  listStudySources,
  saveStudySourcePack,
  searchStudySources,
} from '../api/client'
import { codeStatementLink, isCodeReferenceOnly, safeStatementLink, statementSamples } from '../../study/src/services/questions/codeStatement'
import { IconBook, IconClose, IconSearch, IconUpload } from '../components/Icons'
import LiquidIndicator from '../components/LiquidIndicator'

const MAX_APKG_BYTES = 25 * 1024 * 1024

export default function StudySourcesDialog({ open, onClose, onUseQuestions }) {
  const dialogRef = useRef(null)
  const tabsRef = useRef(null)
  const [tab, setTab] = useState('packs') // packs | import | search
  const [providers, setProviders] = useState([])
  const [packs, setPacks] = useState([])
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  // Anki import form
  const [ankiFile, setAnkiFile] = useState(null)
  const [ankiName, setAnkiName] = useState('')
  const [ankiLicense, setAnkiLicense] = useState('User Imported Anki Deck')

  // JSON pack form
  const [jsonText, setJsonText] = useState('')

  // Source search form
  const [query, setQuery] = useState('')
  const [tagsText, setTagsText] = useState('')
  const [limit, setLimit] = useState('10')
  const [results, setResults] = useState(null)
  const [references, setReferences] = useState([])
  const [searchNotes, setSearchNotes] = useState([])

  const refresh = useCallback(async (signal) => {
    setLoading(true)
    setError('')
    try {
      const data = await listStudySources({ signal })
      if (!signal?.aborted) {
        setProviders(Array.isArray(data?.providers) ? data.providers : [])
        setPacks(Array.isArray(data?.packs) ? data.packs : [])
      }
    } catch (err) {
      if (!signal?.aborted) setError(err.message || '无法读取权威题源列表')
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [])

  useLayoutEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return undefined
    if (open) {
      if (!dialog.open) dialog.showModal()
    } else if (dialog.open) {
      dialog.close()
    }
    return undefined
  }, [open])

  useEffect(() => {
    if (!open) return undefined
    const ctrl = new AbortController()
    void refresh(ctrl.signal)
    return () => ctrl.abort()
  }, [open, refresh])

  const handleDeletePack = async (packId, name) => {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await deleteStudySourcePack(packId)
      setNotice(`已删除题源包「${name || packId}」`)
      await refresh()
    } catch (err) {
      setError(err.message || '删除失败')
    } finally {
      setBusy(false)
    }
  }

  const handleImportAnki = async (event) => {
    event.preventDefault()
    if (!ankiFile) {
      setError('请先选择 .apkg 牌包文件')
      return
    }
    if (ankiFile.size > MAX_APKG_BYTES) {
      setError('Anki 牌包超过 25 MB 大小限制')
      return
    }
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const res = await importStudyAnki(ankiFile, { name: ankiName.trim(), license: ankiLicense.trim() })
      const saved = res?.pack
      setAnkiFile(null)
      setAnkiName('')
      setNotice(`已导入 Anki 牌包「${saved?.name || ankiFile.name}」（共 ${saved?.count ?? saved?.questions?.length ?? 0} 题）`)
      setTab('packs')
      await refresh()
    } catch (err) {
      setError(err.message || 'Anki 导入失败')
    } finally {
      setBusy(false)
    }
  }

  const handleImportJson = async (event) => {
    event.preventDefault()
    if (!jsonText.trim()) {
      setError('请粘贴题源包 JSON 内容')
      return
    }
    let parsed
    try {
      parsed = JSON.parse(jsonText)
    } catch {
      setError('JSON 格式无效，请检查语法')
      return
    }
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const res = await saveStudySourcePack(parsed)
      const saved = res?.pack
      setJsonText('')
      setNotice(`已保存本地题源包「${saved?.name || '题源包'}」（共 ${saved?.count ?? saved?.questions?.length ?? 0} 题）`)
      setTab('packs')
      await refresh()
    } catch (err) {
      setError(err.message || '保存题源包失败')
    } finally {
      setBusy(false)
    }
  }

  const handleSearch = async (event) => {
    event.preventDefault()
    const tags = tagsText.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean)
    const parsedLimit = Math.min(30, Math.max(1, Number(limit) || 10))
    setBusy(true)
    setError('')
    setNotice('')
    setResults(null)
    setReferences([])
    setSearchNotes([])
    try {
      const data = await searchStudySources({ query: query.trim(), tags, limit: parsedLimit })
      const rows = Array.isArray(data?.questions) ? data.questions.filter(q => q && typeof q.stem === 'string') : []
      const references = Array.isArray(data?.references) ? data.references.map(safeStatementLink) : []
      const incomplete = rows.filter(isCodeReferenceOnly)
      const links = [...references, ...incomplete.map(codeStatementLink)].filter(Boolean)
      setReferences([...new Map(links.map(link => [link.url, link])).values()])
      setResults(rows.filter(q => !isCodeReferenceOnly(q)))
      const notes = Array.isArray(data?.notes) ? [...data.notes] : []
      if (incomplete.length) notes.push('已排除 ' + incomplete.length + ' 条不完整题面')
      setSearchNotes(notes)
    } catch (err) {
      setError(err.message || '题源检索失败')
    } finally {
      setBusy(false)
    }
  }

  const handlePickJsonFile = (file) => {
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') setJsonText(reader.result)
    }
    reader.readAsText(file)
  }

  if (!open) return null

  return (
    <dialog
      ref={dialogRef}
      className="study-sources-dialog"
      aria-labelledby="study-sources-title"
      onCancel={(e) => { e.preventDefault(); onClose() }}
      onClick={(e) => { if (e.target === e.currentTarget) onClose() }}
    >
      <div className="study-sources-dialog__panel">
        <header className="study-sources-dialog__head">
          <div>
            <h2 id="study-sources-title"><IconBook size={17} /> 权威题源池与 Anki 导入</h2>
            <p className="caption muted">管理本地真题包、导入 Anki 牌包（.apkg）或直接检索 Codeforces 等公开题源。</p>
          </div>
          <button type="button" className="btn btn--ghost" aria-label="关闭" onClick={onClose}>
            <IconClose size={17} />
          </button>
        </header>

        <nav ref={tabsRef} className="study-sources-dialog__tabs" role="tablist" aria-label="题源管理标签">
          <LiquidIndicator
            containerRef={tabsRef}
            activeKey={`${tab}:${open}:${providers.length + packs.length}`}
            axis="horizontal"
            blur={4}
            radius="999px"
            className="study-sources-dialog__liquid"
          />
          <button type="button" role="tab" aria-selected={tab === 'packs'} className={tab === 'packs' ? 'is-active' : ''} onClick={() => { setTab('packs'); setError('') }}>
            已接入题源 ({providers.length + packs.length})
          </button>
          <button type="button" role="tab" aria-selected={tab === 'import'} className={tab === 'import' ? 'is-active' : ''} onClick={() => { setTab('import'); setError('') }}>
            导入 Anki / JSON
          </button>
          <button type="button" role="tab" aria-selected={tab === 'search'} className={tab === 'search' ? 'is-active' : ''} onClick={() => { setTab('search'); setError('') }}>
            检索题源
          </button>
        </nav>

        <div className="study-sources-dialog__body">
          {error ? <p className="field-error" role="alert">{error}</p> : null}
          {notice ? <p className="study-sources-dialog__notice" role="status">{notice}</p> : null}

          {tab === 'packs' ? (
            <div className="study-sources-dialog__section">
              <h3>内置公开题源</h3>
              {loading && !providers.length ? <p className="caption muted">正在读取…</p> : (
                <ul className="study-sources-list">
                  {providers.map((item) => (
                    <li key={item.id} className="study-sources-item">
                      <div>
                        <strong>{item.name}</strong>
                        <small>{item.sourceTag || item.sourceKind} · {item.license || 'Public'}</small>
                      </div>
                      <span className="study-sources-badge">内置</span>
                    </li>
                  ))}
                  {!providers.length && !loading ? <li className="caption muted">暂无内置公开题源。</li> : null}
                </ul>
              )}

              <h3>本地题源包</h3>
              {!packs.length && !loading ? (
                <p className="caption muted">还没有导入本地题源包。可在「导入 Anki / JSON」中添加 .apkg 牌包或真题 JSON。</p>
              ) : (
                <ul className="study-sources-list">
                  {packs.map((pack) => (
                    <li key={pack.id} className="study-sources-item">
                      <div>
                        <strong>{pack.name}</strong>
                        <small>{pack.count ?? pack.question_count ?? 0} 题 · {pack.license || 'Local Pack'}</small>
                      </div>
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        disabled={busy}
                        onClick={() => handleDeletePack(pack.id, pack.name)}
                        title="删除题源包"
                      >
                        <IconClose size={14} /> 删除
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : null}

          {tab === 'import' ? (
            <div className="study-sources-dialog__section">
              <form className="study-sources-form" onSubmit={handleImportAnki}>
                <h3><IconUpload size={15} /> 导入 Anki 牌包（.apkg）</h3>
                <div className="study-sources-form__row">
                  <input
                    type="file"
                    accept=".apkg"
                    disabled={busy}
                    onChange={(e) => {
                      const picked = e.target.files?.[0] || null
                      setAnkiFile(picked)
                      if (picked && !ankiName) setAnkiName(picked.name.replace(/\.apkg$/i, ''))
                    }}
                  />
                </div>
                <div className="study-sources-form__grid">
                  <input
                    type="text"
                    placeholder="牌包名称（留空使用文件名）"
                    value={ankiName}
                    disabled={busy}
                    onChange={(e) => setAnkiName(e.target.value)}
                  />
                  <input
                    type="text"
                    placeholder="来源协议说明"
                    value={ankiLicense}
                    disabled={busy}
                    onChange={(e) => setAnkiLicense(e.target.value)}
                  />
                </div>
                <button type="submit" className="btn btn--dark btn--sm" disabled={busy || !ankiFile}>
                  {busy ? '导入中…' : '导入 .apkg 牌包'}
                </button>
              </form>

              <form className="study-sources-form" onSubmit={handleImportJson}>
                <h3>保存 JSON 本地题源包</h3>
                <div className="study-sources-form__row">
                  <input
                    type="file"
                    accept=".json,application/json"
                    disabled={busy}
                    onChange={(e) => handlePickJsonFile(e.target.files?.[0])}
                  />
                </div>
                <textarea
                  rows={6}
                  disabled={busy}
                  value={jsonText}
                  onChange={(e) => setJsonText(e.target.value)}
                  placeholder='{"name":"高数真题包","license":"CC-BY","questions":[{"type":"short","stem":"...","answer":"...","tags":["微积分"]}]}'
                />
                <button type="submit" className="btn btn--dark btn--sm" disabled={busy || !jsonText.trim()}>
                  {busy ? '保存中…' : '保存 JSON 题源包'}
                </button>
              </form>
            </div>
          ) : null}

          {tab === 'search' ? (
            <div className="study-sources-dialog__section">
              <form className="study-sources-form" onSubmit={handleSearch}>
                <div className="study-sources-form__grid">
                  <input
                    type="text"
                    placeholder="输入考点关键词或题目描述（如：动态规划 / 二分查找）"
                    value={query}
                    disabled={busy}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                  <input
                    type="text"
                    placeholder="标签过滤（逗号或空格分隔，可选）"
                    value={tagsText}
                    disabled={busy}
                    onChange={(e) => setTagsText(e.target.value)}
                  />
                </div>
                <div className="study-sources-form__actions">
                  <label className="caption muted">
                    最多返回
                    <input
                      type="number"
                      min={1}
                      max={30}
                      value={limit}
                      disabled={busy}
                      onChange={(e) => setLimit(e.target.value)}
                      style={{ width: '4rem', marginLeft: '0.4rem' }}
                    />
                  </label>
                  <button type="submit" className="btn btn--dark btn--sm" disabled={busy || (!query.trim() && !tagsText.trim())}>
                    <IconSearch size={14} /> {busy ? '检索中…' : '检索题源'}
                  </button>
                </div>
              </form>

              {searchNotes.length ? <p className="caption muted">{searchNotes.join('；')}</p> : null}
              {references.length ? (
                <>
                  <h3>原题链接 · 仅供查阅</h3>
                  <p className="caption muted">缺少完整题面，这些链接不计入练习或变式母题。</p>
                  <ul className="study-sources-list">
                    {references.map(link => (
                      <li key={link.url} className="study-sources-item">
                        <a href={link.url} target="_blank" rel="noopener noreferrer" style={{ overflowWrap: 'anywhere' }}>{link.title}</a>
                      </li>
                    ))}
                  </ul>
                </>
              ) : null}
              {results !== null ? (
                results.length ? (
                  <>
                    <div className="study-sources-results-head">
                      <span>命中 {results.length} 道题</span>
                      {onUseQuestions ? (
                        <button
                          type="button"
                          className="btn btn--ghost btn--sm"
                          onClick={() => {
                            const seeds = results.map(q => {
                              if (q.type !== 'code' || statementSamples(q.stem).length) return q
                              const samples = q.programming?.tests?.filter(test => test.public !== false)
                                .map(test => '样例输入\n' + test.input + '\n样例输出\n' + test.expected)
                              return samples?.length ? { ...q, stem: [q.stem, ...samples].join('\n') } : q
                            })
                            onUseQuestions(seeds, query.trim() || '权威题源检索')
                            onClose()
                          }}
                        >
                          带入练习对话作为母题
                        </button>
                      ) : null}
                    </div>
                    <ul className="study-sources-list">
                      {results.map((q) => (
                        <li key={q.id} className="study-sources-item study-sources-item--question">
                          <div>
                            <strong>{q.stem}</strong>
                            <small>{q.sourceTag || q.type} · 参考答案：{(q.answer || '').slice(0, 100)}</small>
                          </div>
                        </li>
                      ))}
                    </ul>
                  </>
                ) : references.length ? null : <p className="caption muted">暂未检索到匹配题目，请换个关键词或导入本地题源包。</p>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </dialog>
  )
}
