function preference(key, value) {
  try {
    if (value !== undefined) sessionStorage.setItem(key, value)
    return sessionStorage.getItem(key)
  } catch {
    return null
  }
}

const archiveForm = document.getElementById('import-archive-form')
const archiveFile = document.getElementById('archive-file')
const archiveFolder = document.getElementById('archive-folder')
const importFolderField = document.getElementById('import-folder-field')
if (archiveForm instanceof HTMLFormElement && archiveFile instanceof HTMLInputElement &&
    archiveFolder instanceof HTMLInputElement && importFolderField && 'webkitdirectory' in archiveFolder) {
  importFolderField.hidden = false
  archiveFolder.addEventListener('change', () => {
    archiveFile.required = !archiveFolder.files?.length
    if (!archiveFile.required) archiveFile.value = ''
  })
  archiveFile.addEventListener('change', () => {
    if (archiveFile.files?.length) archiveFolder.value = ''
    archiveFile.required = !archiveFolder.files?.length
  })
  archiveForm.addEventListener('formdata', ({ formData }) => {
    for (const file of archiveFolder.files ?? []) formData.append('folder_path', file.webkitRelativePath)
  })
}

const tree = document.getElementById('file-tree')
const treeToggle = document.getElementById('tree-toggle')
if (tree && treeToggle) {
  treeToggle.hidden = false
  function setTree(open) {
    tree.hidden = !open
    treeToggle.setAttribute('aria-expanded', String(open))
    const label = open ? 'Hide file tree' : 'Show file tree'
    treeToggle.setAttribute('aria-label', label)
    treeToggle.title = label
  }
  setTree(preference('uam-file-tree') !== 'closed')
  treeToggle.addEventListener('click', () => {
    setTree(tree.hidden)
    preference('uam-file-tree', tree.hidden ? 'closed' : 'open')
  })
}

const details = document.getElementById('record-details')
const detailsToggle = document.getElementById('details-toggle')
const pin = document.getElementById('details-pin')
if (details instanceof HTMLDialogElement && detailsToggle && pin) {
  detailsToggle.hidden = false
  const canPin = () => getComputedStyle(pin).display !== 'none'
  const prefersPinned = () => preference('uam-details') === 'pinned'
  function showDetails(pinned) {
    if (details.open) details.close()
    details.dataset.mode = pinned ? 'pinned' : 'modal'
    details.setAttribute('closedby', pinned ? 'none' : 'any')
    pin.textContent = pinned ? 'Unpin' : 'Pin'
    pin.setAttribute('aria-pressed', String(pinned))
    if (pinned) details.show()
    else details.showModal()
    detailsToggle.setAttribute('aria-expanded', 'true')
  }
  detailsToggle.addEventListener('click', () => {
    if (details.open) details.close('close')
    else showDetails(canPin() && prefersPinned())
  })
  pin.addEventListener('click', () => {
    const keepOpen = details.dataset.mode !== 'pinned'
    preference('uam-details', keepOpen ? 'pinned' : 'closed')
    showDetails(keepOpen)
    if (canPin()) pin.focus()
  })
  details.addEventListener('close', () => {
    if (details.open) return
    if (details.returnValue === 'close' && details.dataset.mode === 'pinned') preference('uam-details', 'closed')
    details.returnValue = ''
    detailsToggle.setAttribute('aria-expanded', 'false')
  })
  addEventListener('resize', () => {
    if (!details.open) return
    const shouldPin = canPin() && prefersPinned()
    if (shouldPin !== (details.dataset.mode === 'pinned')) showDetails(shouldPin)
  })
  if (canPin() && prefersPinned()) {
    showDetails(true)
    if (details.contains(document.activeElement)) document.activeElement.blur()
  } else if (details.hasAttribute('data-initial-open')) showDetails(false)
}

const search = document.getElementById('file-search')
const searchToggle = document.getElementById('search-toggle')
if (search instanceof HTMLDialogElement && searchToggle) {
  searchToggle.addEventListener('click', (event) => {
    event.preventDefault()
    if (!search.open) search.showModal()
  })
  addEventListener('keydown', (event) => {
    if (event.isComposing || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k') return
    if (search.open || document.querySelector('dialog:modal')) return
    event.preventDefault()
    search.showModal()
  })
}

if (!('closedBy' in HTMLDialogElement.prototype)) {
  for (const dialog of document.querySelectorAll('.record-details, .search-dialog')) {
    let pressedOutside = false
    const outside = ({ clientX, clientY }) => {
      const bounds = dialog.getBoundingClientRect()
      return clientX < bounds.left || clientX > bounds.right || clientY < bounds.top || clientY > bounds.bottom
    }
    dialog.addEventListener('pointerdown', (event) => {
      pressedOutside = outside(event)
    })
    dialog.addEventListener('pointerup', (event) => {
      if (dialog.matches(':modal') && pressedOutside && outside(event)) dialog.close()
      pressedOutside = false
    })
  }
}
