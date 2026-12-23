import React from 'react'

/** What a page can begin with: a picture drawn in characters (pixel type, 24 to a row; what stands
    in braces is lit), a name and a line about it. Under the terminal of a new conversation and of a
    new practice; the styles are the ones of 接着看 (styles/home.css, .recent). */
export default function StartTiles({ title, items }) {
  return (
    <section className="recent recent--starts" aria-label={title} style={{ '--tiles': items.length }}>
      <header className="recent__head"><h3>{title}</h3></header>
      <ul>
        {items.map(({ name, description, drawing, ...button }) => (
          <li key={name}>
            <button type="button" aria-label={name} aria-description={description} {...button}>
              <span className="recent__frame ink">
                <pre aria-hidden="true">{drawing.join('\n').split(/[{}]/).map((part, i) => i % 2 ? <mark key={i}>{part}</mark> : part)}</pre>
              </span>
              <span className="recent__title">{name}</span>
              <span className="recent__meta">{description}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}
