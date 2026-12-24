import { useEffect, useState } from 'react'

const MOBILE_QUERY = '(max-width: 760px)'

/** Whether a media query matches, kept up to date. */
export function useMedia(query) {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches)
  useEffect(() => {
    const media = window.matchMedia(query)
    const update = () => setMatches(media.matches)
    media.addEventListener('change', update)
    update()
    return () => media.removeEventListener('change', update)
  }, [query])
  return matches
}

export default function useMobileViewport() {
  return useMedia(MOBILE_QUERY)
}
