export function numericSetting(settings, error) {
  return (key, min, max, integer = false) => {
    const value = Number(settings[key])
    if (!Number.isFinite(value) || value < min || value > max || integer && !Number.isInteger(value)) {
      throw Error(error)
    }
    settings[key] = value
  }
}
