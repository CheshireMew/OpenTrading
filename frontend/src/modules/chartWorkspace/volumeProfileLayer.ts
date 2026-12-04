import { registerRendererLayer } from '@luxalgo/vela/plugin'
import { buildVolumeProfile, profileBarEnd, volumeProfileWindow, VOLUME_PROFILE_DEFAULTS, type VolumeProfile, type VolumeProfileSource } from './volumeProfile'
import { periodDuration } from './replayModel'
import {isTickTimeframe} from './intervals.mjs'
import {cw} from './locale'

export const VOLUME_PROFILE_LAYER = 'opentrading-volume-profile'

// The public layer API keeps the histogram beneath candles and uses the same
// price projection, including inverted/logarithmic scales and device pixels.
registerRendererLayer({
  id: VOLUME_PROFILE_LAYER,
  placement: 'below-data',
  create: () => {
    let canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D | null, memoKey = '', memoSource: VolumeProfileSource | undefined, profile: VolumeProfile | undefined
    return {
      mount(element) { canvas = element; ctx = element.getContext('2d') },
      render({ data, bars, coords, scale, bounds, theme }) {
        if (!ctx) return
        ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, canvas.width, canvas.height)
        const source = data as VolumeProfileSource | null
        if (!source || bounds.height <= 0 || !bars.length) { memoKey = ''; profile = undefined; return }
        const viewport = coords.visibleTimeRange()
        source.onViewport(viewport)
        const tick=isTickTimeframe(source.timeframe),logical=coords.visibleLogicalRange()
        const range = tick?{from:logical.from,to:logical.to}:volumeProfileWindow(bars, viewport, source.timeframe, source.cutoff())
        if (!range) return
        const inputs = { ...VOLUME_PROFILE_DEFAULTS, ...source.inputs }
        const rows = Math.max(2, Math.min(400, Number(inputs.rows) || VOLUME_PROFILE_DEFAULTS.rows))
        const actual=inputs.profileSource==='trades'
        const drawNote=(message:string)=>{if(!ctx)return;ctx.save();ctx.scale(coords.dpr,coords.dpr);ctx.font=`11px ${theme.fontFamily}`;ctx.fillStyle=theme.textColor;ctx.fillText(message,8,bounds.top+bounds.height-8);ctx.restore()}
        if(actual){
          const selected=tick?source.bars.slice(Math.max(0,Math.ceil(logical.from)),Math.floor(logical.to)+1):source.bars.filter(bar=>bar.time>=range.from&&bar.time<range.to)
          if(!selected.length){source.profileFor?.([]);drawNote(cw('profileTradesempty'));return}
          try{profile=source.profileFor?.(selected)}catch{profile=undefined;drawNote(cw('profileTradesRangeTooLarge'));return}
          if(!profile){drawNote(cw('profileTrades'+(source.tradeState?.()??'loading')));return}
        }
        const key = `${source.revision}:${range.from}:${tick?range.to:Math.ceil(range.to / periodDuration(source.dataTimeframe))}:${rows}:${inputs.valueAreaPct}`
        if (!actual&&(key !== memoKey || source !== memoSource)) {
          memoKey = key; memoSource = source
          profile = buildVolumeProfile(tick?source.bars.slice(Math.max(0,Math.ceil(logical.from)),Math.floor(logical.to)+1):source.bars.filter(bar => bar.time >= range.from && bar.time < range.to &&
            (!source.replay || profileBarEnd(bar, source.dataTimeframe) <= range.to)), rows, Number(inputs.valueAreaPct) / 100)
        }
        if (!profile || profile.maxVolume <= 0) return
        const dpr = coords.dpr, left = 8, maxWidth = Math.max(0, coords.width - left) * Math.max(.05, Math.min(.9, Number(inputs.widthPct) / 100))
        const pixel = (value: number) => Math.round(value * dpr) / dpr
        ctx.save(); ctx.scale(dpr, dpr)
        ctx.beginPath(); ctx.rect(0, bounds.top, coords.width, bounds.height); ctx.clip()
        for (const [index, row] of profile.rows.entries()) {
          const total = row.up + row.down
          if (total <= 0) continue
          const y1 = coords.priceToY(row.price, scale, bounds), y2 = coords.priceToY(row.price + profile.rowHeight, scale, bounds)
          const top = pixel(Math.min(y1, y2)), height = Math.abs(pixel(y1) - pixel(y2))
          const h = Math.max(1 / dpr, height - (height >= 3 / dpr ? 1 / dpr : 0))
          const width = total / profile.maxVolume * maxWidth, upWidth = row.up / total * width
          ctx.globalAlpha = index >= profile.vaFrom && index <= profile.vaTo ? .72 : .4
          ctx.fillStyle = String(inputs.upColor); ctx.fillRect(left, top, upWidth, h)
          ctx.fillStyle = String(inputs.downColor); ctx.fillRect(left + upWidth, top, width - upWidth, h)
        }
        if (inputs.showPoc !== false) {
          const row = profile.rows[profile.poc]!, y = pixel(coords.priceToY(row.price + profile.rowHeight / 2, scale, bounds)) + .5 / dpr
          ctx.globalAlpha = .9; ctx.strokeStyle = '#f4c76b'; ctx.lineWidth = 1 / dpr
          ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(left + maxWidth + 8, y); ctx.stroke()
        }
        ctx.restore()
        drawNote(cw(actual?'profileTrades':'profileCandles'))
      },
    }
  },
})
