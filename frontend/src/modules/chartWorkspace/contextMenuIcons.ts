import { h, render, type Component } from 'vue'
import IconRestore from '@tabler/icons-vue/icons/IconRestore'
import IconEraser from '@tabler/icons-vue/icons/IconEraser'
import IconChartBarOff from '@tabler/icons-vue/icons/IconChartBarOff'
import IconChartLine from '@tabler/icons-vue/icons/IconChartLine'
import IconChartCandle from '@tabler/icons-vue/icons/IconChartCandle'
import IconSettings from '@tabler/icons-vue/icons/IconSettings'
import IconArrowUpRight from '@tabler/icons-vue/icons/IconArrowUpRight'
import IconArrowDownRight from '@tabler/icons-vue/icons/IconArrowDownRight'
import IconBellPlus from '@tabler/icons-vue/icons/IconBellPlus'
import IconBellX from '@tabler/icons-vue/icons/IconBellX'
import IconEdit from '@tabler/icons-vue/icons/IconEdit'
import IconTargetArrow from '@tabler/icons-vue/icons/IconTargetArrow'
import IconArrowsMaximize from '@tabler/icons-vue/icons/IconArrowsMaximize'
import IconArrowsUpDown from '@tabler/icons-vue/icons/IconArrowsUpDown'
import IconRuler2 from '@tabler/icons-vue/icons/IconRuler2'
import IconPercentage from '@tabler/icons-vue/icons/IconPercentage'
import IconMathFunction from '@tabler/icons-vue/icons/IconMathFunction'
import IconTag from '@tabler/icons-vue/icons/IconTag'
import IconClock from '@tabler/icons-vue/icons/IconClock'
import IconMinus from '@tabler/icons-vue/icons/IconMinus'
import IconWorld from '@tabler/icons-vue/icons/IconWorld'
import IconPhoto from '@tabler/icons-vue/icons/IconPhoto'
import IconLetterT from '@tabler/icons-vue/icons/IconLetterT'
import IconEye from '@tabler/icons-vue/icons/IconEye'

const icons: Record<string, Component> = {
  'reset-view': IconRestore,
  'reset-price-scale': IconRestore,
  'remove-drawings': IconEraser,
  'remove-indicators': IconChartBarOff,
  auto: IconArrowsMaximize,
  invert: IconArrowsUpDown,
  'scale:regular': IconRuler2,
  'scale:percent': IconPercentage,
  'scale:indexed': IconChartLine,
  'scale:log': IconMathFunction,
  labels: IconTag,
  levels: IconMinus,
  'toggle:axisLabels': IconRuler2,
  'toggle:scalePriceOnly': IconChartCandle,
  'toggle:priceLabel': IconTag,
  'toggle:countdown': IconClock,
  'toggle:currentPriceLine': IconMinus,
  timezone: IconWorld,
  'part:logo': IconPhoto,
  'part:name': IconLetterT,
  'part:market': IconClock,
  'part:ohlc': IconChartCandle,
  'part:change': IconPercentage,
  chart: IconEye,
}
const markup = new Map<Component, string>()

function menuIcon(id: string): Component | undefined {
  if (id.startsWith('settings:')) return IconSettings
  if (id.startsWith('tz:')) return IconWorld
  if (id.startsWith('action:opentrading-price-alert-')) return IconBellPlus
  if (id.startsWith('action:opentrading-alert-')) return id.endsWith('-edit') ? IconEdit : IconBellX
  if (id.startsWith('action:opentrading-trading-')) {
    if (id.endsWith('-exit')) return IconTargetArrow
    return id.endsWith('--1') ? IconArrowDownRight : IconArrowUpRight
  }
  return icons[id]
}

// Vela's stable action IDs survive localization. Use its own icon column and
// leave existing icons, checkmarks, submenu arrows and click handlers intact.
export function decorateContextMenuItem(row: Element) {
  if (!row.matches('.vela-menu-item[data-vei-id]') || row.querySelector(':scope > .vela-icon:not(.vela-menu-arrow)')) return
  const id = row.getAttribute('data-vei-id')!, component = menuIcon(id)
  const label = row.querySelector(':scope > .vela-menu-label')
  if (!component || !label) return
  const doc = row.ownerDocument
  if (!markup.has(component)) {
    const host = doc.createElement('span')
    render(h(component, { size: 16, stroke: 1.5, style: { strokeWidth: 1.5 }, 'aria-hidden': 'true', focusable: 'false' }), host)
    markup.set(component, host.innerHTML)
    render(null, host)
  }
  const icon = doc.createElement('span')
  icon.className = 'vela-icon cw-menu-icon'
  icon.setAttribute('aria-hidden', 'true')
  icon.dataset.cwMenuIcon = id
  icon.innerHTML = markup.get(component)!
  label.before(icon)
}
