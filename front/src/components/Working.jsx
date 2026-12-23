import React, { useEffect, useState } from 'react'
import '../styles/terminal.css'

// A job the person is waiting on, said plainly where its result will appear: which tool is running (name),
// what is being done, the seconds so far and how long it usually takes. Used by the workbench tabs.
export default function Working({ name = '工作台', label, hint = '' }) {
  const [started] = useState(() => Date.now())
  const [now, setNow] = useState(started)
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  const seconds = Math.round((now - started) / 1000)
  return (
    <section className="working term ink" role="status" aria-live="polite">
      <header className="term__head"><span className="term__name">{name}</span><span aria-hidden="true">{seconds} 秒</span></header>
      <ol className="term__log"><li data-state="now">{label}</li></ol>
      <div className="term__bar" aria-hidden="true"><span /></div>
      {hint ? <p className="term__note">{hint}</p> : null}
    </section>
  )
}
