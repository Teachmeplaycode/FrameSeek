import React, { useEffect, useRef } from 'react'
import './materials.css'

export function MaterialDialog({ title, children, onCancel }) {
  const ref = useRef()
  useEffect(() => {
    const dialog = ref.current
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return <dialog ref={ref} aria-label={title} className="material-dialog" onCancel={onCancel}>
    <header><strong>{title}</strong><button onClick={onCancel}>取消</button></header>
    {children}
  </dialog>
}

export default function MaterialPreview({ note, onAccept, onCancel }) {
  return <MaterialDialog title="核对出题资料" onCancel={onCancel}>
    <p>以下正文、引用的源码和插图会在你开始出题时发给模型。确认前请检查是否含有私人信息。</p>
    <div className="material-list">{note.sections.map((section, i) => <section key={i}>
      <strong>{i + 1} · {section.path}</strong>
      <pre>{section.text}</pre>
      {section.images?.map((image, j) => <figure key={j}>
        <img src={image.dataUrl} alt={image.alt}/><figcaption>{section.assetRefs[j].path}</figcaption>
      </figure>)}
    </section>)}</div>
    <footer><span>{note.sections.length} 段 · {Array.from(note.text).length} 字</span>
      <button className="material-accept" onClick={onAccept}>确认资料，前往出题</button></footer>
  </MaterialDialog>
}
