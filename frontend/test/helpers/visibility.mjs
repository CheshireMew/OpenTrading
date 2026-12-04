// Hit testing catches clipping and stacking failures that DOM presence alone misses.
export async function installVisibilityProbe(page) {
  await page.evaluate(`window.auditVisibility = ${auditVisibility.toString()}`)
}

async function auditVisibility(root) {
  const blocked = [], controls = [...root.querySelectorAll('button,input:not([type=hidden]),select,textarea,summary,a[href],[role=button],[role=tab],[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox],label:has(>input.sr-only)')]
  let checked = 0
  for (const control of controls) {
    if (!control.isConnected || control.closest('[inert],[aria-hidden=true],[data-page-dialog-inactive]')) continue
    if (!control.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true }) || control.classList.contains('sr-only')) continue
    if (control.matches('[role=slider]:disabled')) continue
    if (control.closest('[popover]:not(:popover-open)')) continue
    let collapsed = false
    for (let ancestor = control.parentElement; ancestor; ancestor = ancestor.parentElement) {
      if (ancestor.matches('details:not([open])') && !ancestor.querySelector(':scope > summary')?.contains(control)) { collapsed = true; break }
    }
    if (collapsed) continue
    let rect = control.getBoundingClientRect()
    const style = getComputedStyle(control)
    if (!rect.width || !rect.height || style.visibility !== 'visible' || style.display === 'none' || style.opacity === '0') continue
    checked++
    let hit
    const exposed = () => {
      rect = control.getBoundingClientRect()
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2
      hit = document.elementFromPoint(x, y)
      return x >= 0 && x < innerWidth && y >= 0 && y < innerHeight &&
        (control.contains(hit) || style.pointerEvents === 'none')
    }
    if (exposed()) continue
    control.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })
    if (exposed()) continue
    blocked.push({ element: (control.getAttribute('aria-label') || control.textContent || control.getAttribute('placeholder') || control.tagName).trim().slice(0, 100),
      class: String(control.className).slice(0, 100), rect: [rect.x, rect.y, rect.width, rect.height].map(Math.round),
      covering: hit ? (hit.tagName + '.' + String(hit.className)).slice(0, 150) : 'outside viewport' })
  }
  return { checked, blocked }
}
