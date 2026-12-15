import { useEffect, useRef, type KeyboardEvent } from 'react'

// Scope keyboard navigation to the active dialog's own DOM, not to document:
// a user can open the notification dialog above the user detail dialog.
export function useDialogKeyboard(onClose: () => void) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const opener = document.activeElement
    ref.current?.focus()
    return () => {
      if (opener instanceof HTMLElement) opener.focus()
    }
  }, [])

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.stopPropagation()
      onClose()
      return
    }
    if (event.key !== 'Tab') return
    const controls = event.currentTarget.querySelectorAll<HTMLElement>(
      'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href]',
    )
    if (!controls.length) return
    const first = controls[0], last = controls[controls.length - 1]
    const atStart = document.activeElement === first || document.activeElement === event.currentTarget
    if (event.shiftKey ? atStart : document.activeElement === last) {
      event.preventDefault()
      ;(event.shiftKey ? last : first).focus()
    }
  }

  return { ref, onKeyDown, tabIndex: -1 }
}
