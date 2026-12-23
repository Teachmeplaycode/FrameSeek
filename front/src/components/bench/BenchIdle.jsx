import React from 'react'
import '../../styles/terminal.css'

/** A tool of the workbench that has not run for this video: a terminal that says what it would do and,
    if it can be started here, starts it. problem: why the last run left nothing. */
export default function BenchIdle({ name, title, action = '', onAction = null, note = '', problem = '', children }) {
  return (
    <section className="bench-idle term ink" aria-label={title}>
      <header className="term__head"><span className="term__name">{name}</span><span>{problem ? '没有完成' : '等待运行'}</span></header>
      {problem ? <p className="bench-idle__problem" role="status">{problem}</p> : null}
      <h3 className="bench-idle__title"><span aria-hidden="true">&gt; </span>{title}</h3>
      <p className="bench-idle__text">{children}</p>
      {onAction ? (
        <footer className="term__foot">
          <span className="bench-idle__note">{note}</span>
          <button type="button" className="term__run" onClick={onAction}><span>{action}</span><span aria-hidden="true">↵</span></button>
        </footer>
      ) : null}
    </section>
  )
}
