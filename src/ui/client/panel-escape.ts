/** DSH orders dialogs and body-portaled menus by document order. Include the
 * panel's smaller popups so one key press dismisses only the foreground layer. */
const layers = '[aria-modal="true"]:is([role="dialog"], [role="alertdialog"]), [role="menu"], [data-kb-popup]'

function foregroundLayer(doc: Document): HTMLElement | undefined {
  return Array.from(doc.querySelectorAll<HTMLElement>(layers)).reverse().find(element =>
    !element.closest('[hidden], [inert], [aria-hidden="true"]')
    && element.checkVisibility?.({ visibilityProperty: true }) !== false)
}

export function listenForEscape(layer: HTMLElement | null, dismiss: () => void): (() => void) | undefined {
  if (layer === null) return
  return listenForDismiss(layer.ownerDocument, foreground => foreground === layer, dismiss)
}

const focusableSelector = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/**
 * Trap Tab inside a modal layer (`aria-modal="true"`): without this, keyboard
 * focus walks behind the overlay to covered host controls. Only the
 * foreground (last in document order) modal traps, so stacked dialogs hand
 * focus back cleanly when the top one closes. Focus already outside the
 * layer is pulled to its first control on the next Tab.
 */
export function listenForFocusTrap(layer: HTMLElement | null): (() => void) | undefined {
  if (layer === null) return
  const doc = layer.ownerDocument
  const onKey = (event: KeyboardEvent): void => {
    if (event.key !== 'Tab' || event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey || event.isComposing) return
    // A portaled menu owns the keyboard until dismissed, even outside the panel.
    if (doc.querySelector('dialog:modal') || foregroundLayer(doc) !== layer) return
    const focusable = Array.from(layer.querySelectorAll<HTMLElement>(focusableSelector)).filter(element =>
      element.tabIndex >= 0 && !element.closest('[hidden], [inert], [aria-hidden="true"]')
      && element.checkVisibility?.({ visibilityProperty: true }) !== false)
    if (focusable.length === 0) { event.preventDefault(); return }
    const first = focusable[0]!, last = focusable[focusable.length - 1]!
    const active = doc.activeElement
    if (active === null || !layer.contains(active)) { event.preventDefault(); (event.shiftKey ? last : first).focus(); return }
    if (event.shiftKey && active === first) { event.preventDefault(); last.focus() }
    else if (!event.shiftKey && active === last) { event.preventDefault(); first.focus() }
  }
  doc.addEventListener('keydown', onKey)
  return () => doc.removeEventListener('keydown', onKey)
}

export function listenForDismiss(doc: Document, canDismiss: (foreground?: HTMLElement) => boolean, dismiss: () => void): () => void {
  const onKey = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229
        || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return
    // A native modal occupies the browser's top layer regardless of DOM order.
    if (doc.querySelector('dialog:modal')) return
    const foreground = foregroundLayer(doc)
    if (!canDismiss(foreground)) return
    event.preventDefault()
    event.stopPropagation()
    if (!event.repeat) dismiss()
  }
  doc.addEventListener('keydown', onKey)
  return () => doc.removeEventListener('keydown', onKey)
}
