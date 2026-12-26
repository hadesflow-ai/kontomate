import * as React from "react"

/**
 * Radix gives the focus back only to a dialog's Trigger. A dialog opened by state has none: the focus goes back to what had it before.
 * `remember` stands first in the content: it is rendered when the dialog opens, before a field with autoFocus takes the focus.
 */
export function useReturnFocus(onCloseAutoFocus?: (e: Event) => void) {
  const before = React.useRef<Element | null>(null)
  return {
    remember: <Remember into={before} />,
    onCloseAutoFocus: (e: Event) => {
      onCloseAutoFocus?.(e)
      const el = before.current
      if (e.defaultPrevented || !(el instanceof HTMLElement) || !el.isConnected || el === document.body) return
      e.preventDefault()
      el.focus()
    },
  }
}

function Remember({ into }: { into: React.MutableRefObject<Element | null> }) {
  const [before] = React.useState(() => document.activeElement)
  React.useEffect(() => { into.current = before }, [into, before])
  return null
}
