export const PRESET_COLORS: readonly string[]
export function buildPresetColorGrid(presets: readonly string[], color: string, onChange: (color: string) => void, label?: string): {
  el: HTMLDivElement
  setValue: (color: string) => void
  focusSelected: () => void
}
