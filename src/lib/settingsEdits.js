export function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function equalSettingsValue(a, b) {
  if (Object.is(a, b)) return true
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((value, index) => equalSettingsValue(value, b[index]))
  if (!record(a) || !record(b)) return false
  return Object.keys(a).length === Object.keys(b).length
    && Object.keys(a).every(key => Object.hasOwn(b, key) && equalSettingsValue(a[key], b[key]))
}

export function rebaseSettings(base, current, draft, choose) {
  function merge(before, saved, edited, path) {
    if (equalSettingsValue(edited, before)) return saved
    if (equalSettingsValue(saved, before) || equalSettingsValue(saved, edited)) return edited
    if ((before === undefined || record(before)) && record(saved) && record(edited)) {
      const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(saved), ...Object.keys(edited)])
      return Object.fromEntries([...keys].flatMap(key => {
        const value = merge(Object.hasOwn(before ?? {}, key) ? before[key] : undefined,
          Object.hasOwn(saved, key) ? saved[key] : undefined, Object.hasOwn(edited, key) ? edited[key] : undefined, [...path, key])
        return value === undefined ? [] : [[key, value]]
      }))
    }
    return choose({ path, saved, edited }) ? edited : saved
  }
  return merge(base, current, draft, [])
}

export function chooseSettingsValue({ path, saved, edited }) {
  const label = path.join(' / ')
  const display = value => value === undefined ? '(removed)' : JSON.stringify(value)
  return window.confirm(`Both copies changed ${label}.\n\nSaved: ${display(saved)}\nYour edit: ${display(edited)}\n\nOK keeps your edit. Cancel keeps the saved value.`)
}
