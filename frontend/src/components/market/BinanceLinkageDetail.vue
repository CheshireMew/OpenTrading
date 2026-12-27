<template>
  <section class="link-detail">
    <header v-if="!item"><strong>{{ t('linkage.title') }}</strong></header>
    <p v-if="!item">{{ status }}</p>
    <template v-else>
      <div v-if="queued" class="link-alert">{{ queued }}</div>
      <header><strong>{{ t('linkage.title') }}</strong><span>{{ time }}</span></header>
      <div class="link-metrics">
        <span>{{ t('linkage.day') }}<b>{{ number(item.recent) }}</b></span>
        <span>{{ t('linkage.week') }}<b>{{ number(item.correlation) }}</b></span>
        <span>β<b>{{ number(item.beta) }}</b></span>
      </div>
      <table>
        <thead><tr><th>BTC</th><th>{{ t('linkage.same') }}</th><th>{{ t('linkage.avg') }}</th><th>{{ t('linkage.break') }}</th></tr></thead>
        <tbody>
          <tr v-for="dir in directions" :key="dir">
            <th>{{ t('linkage.' + dir) }}</th>
            <td>{{ ratio(item[dir].followed, item[dir].events) }}</td>
            <td>{{ item[dir].average_pct == null ? '—' : number(item[dir].average_pct) + '%' }}</td>
            <td>{{ ratio(item[dir].interrupted, item[dir].opposing_trends) }}</td>
          </tr>
        </tbody>
      </table>
      <div v-if="visiblePeers.length" :class="{ 'focus-peers': focusPeers }">
        <strong>{{ t(showShapes ? 'linkage.shapePeers' : focusPeers ? 'linkage.focusPeers' : 'linkage.peers') }}</strong>
        <table>
          <thead><tr>
            <th>{{ t('binanceMarket.columns.asset') }}</th>
            <template v-if="showShapes">
              <th>{{ t('linkage.path') }}</th><th>{{ t('linkage.detrended') }}</th><th>{{ t('linkage.offset') }}</th>
            </template>
            <template v-else><th>5m</th><th>1h</th><th>{{ t('linkage.residual') }}</th></template>
          </tr></thead>
          <tbody>
            <tr v-for="peer in visiblePeers" :key="peer.key">
              <th :title="venue(peer.key)">
                <button v-if="accessible.has(peer.key)" type="button" @click="emit('select',peer.key)">{{ shortName(peer.key) }}</button>
                <span v-else>{{ shortName(peer.key) }}</span>
              </th>
              <template v-if="'offset_minutes' in peer">
                <td>{{ number(peer.correlation) }}</td><td>{{ number(peer.detrended) }}</td>
                <td>{{ formatOffset(peer.offset_minutes) }}</td>
              </template>
              <template v-else>
                <td :class="{ strong: item.links[peer.key] }">{{ number(peer.correlation) }}</td>
                <td>{{ number(peer.hourly) }}</td><td>{{ number(peer.residual) }}</td>
              </template>
            </tr>
          </tbody>
        </table>
      </div>
      <details>
        <summary>{{ t('linkage.rules') }} · {{ venue(item.key) }}</summary>
        <p v-if="focusPeers">{{ t('linkage.shapeRule') }}</p>
        <p>{{ t('linkage.calc') }}</p><p>{{ t('linkage.events') }}</p>
        <p>{{ t('linkage.groupRule') }}</p><p>{{ t('linkage.filterRule') }}</p>
      </details>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { isSimilarPeer, shortName, type FocusPeer, type Linkage } from '@/modules/market/binanceLinkage'
const props = defineProps<{ item?: Linkage; focusPeers?: FocusPeer[]; time: string; status: string; queued: string; accessible: Set<string> }>()
const visiblePeers = computed(() => props.focusPeers ?? props.item?.peers.filter(isSimilarPeer) ?? [])
const showShapes = computed(() => visiblePeers.value.length > 0 && 'offset_minutes' in visiblePeers.value[0])
const emit = defineEmits<{ select: [key: string] }>()
const { t } = useI18n()
const formatOffset = (minutes: number) => minutes === 0 ? t('linkage.aligned')
  : t(minutes < 0 ? 'linkage.earlier' : 'linkage.later', { n: Math.abs(minutes) })
const directions = ['down','up'] as const
const number = (n: number | null) => n == null ? '—' : (n > 0 ? '+' : '') + n.toFixed(2)
const ratio = (n: number, count: number) => count ? n + '/' + count : '—'
const venue = (key: string) => key.split(':')[1] + ' · ' + t('binanceMarket.market.' + key.split(':')[0])
</script>

<style scoped>
.link-detail { display:grid; gap:12px; padding:2px 0 16px; margin-bottom:14px; border-bottom:1px solid var(--ui-border); color:var(--ui-text); font-size:12px; font-variant-numeric:tabular-nums; }
header,.link-metrics { display:flex; justify-content:space-between; gap:8px; }
header strong { font-size:14px; }
.focus-peers { order:-1; padding-bottom:10px; border-bottom:1px solid var(--ui-border); }
.focus-peers strong { font-size:14px; }
.focus-peers table { margin-top:6px; }
header span,details,.link-metrics span,thead { color:var(--ui-muted); }
.link-metrics b { display:block; font-size:16px; color:var(--ui-title); }
table { width:100%; text-align:right; }
th,td { font-weight:400; padding:3px 0; }
th:first-child { text-align:left; max-width:96px; overflow:hidden; text-overflow:ellipsis; }
button,summary { cursor:pointer; }
button { color:var(--ui-blue); }
button:hover { text-decoration:underline; }
.link-alert,.strong { color:var(--ui-warningInk,#d79423); }
details p { line-height:1.6; margin-top:6px; }
</style>
