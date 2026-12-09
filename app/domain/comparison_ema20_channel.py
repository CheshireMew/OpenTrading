"""Frozen EMA20 channel breakout, 5m execution with completed-hour filtering.

This is the selected 1.25% original recipe, not the retired cross/retest EMA.
Entry fees are inside this recipe's all-in budget, as in its research ledger.
"""
import math

KEY = "ema20_5m"
NAME = "EMA20通道突破"
STEP = 300_000
VERSION = "ema20-channel-hourly-cooldown-confirmation-stop125-v1"


class Ema20Channel:
    def __init__(self, broker):
        self.broker = broker
        self.state = broker.state[KEY]
        if self.state['version'] != VERSION:
            raise ValueError('EMA20通道突破版本不一致')

    @property
    def account(self):
        return self.broker.state['accounts'][KEY]

    @classmethod
    def attach(cls, broker, warmup, *, require_ready=True):
        from app.domain.strategy_comparison import empty_account
        broker.state['accounts'][KEY] = empty_account(broker.state['initial'])
        broker.state[KEY] = dict(version=VERSION, through=None, current_open=None,
            observed_at=broker.state['started_at'], price=broker.state['price'], count=0,
            center=None, atr=None, atr_sum=0., atr_count=0, previous=None,
            upper=None, lower=None, range_ema=None, ranges=[], higher_bucket=None,
            higher_bars=0, higher_last_end=None, higher_count=0, higher_sum=0., higher_ema=None,
            waiting=0, origin=0, edge=0., allow_after=0)
        e = cls(broker)
        for b in sorted(warmup, key=lambda b:b['time']):
            e.validate(b)
            if not b['closed'] or b['closeTime'] > broker.state['started_at']:
                raise ValueError('EMA20预热数据含未来K线')
            e._closed(b, trade=False)
        if require_ready and (e.state['count'] < 650 or e.state['higher_ema'] is None):
            raise ValueError('EMA20预热行情不足，需650根五分钟K线和50个完整小时')
        return e

    @staticmethod
    def validate(b):
        if b['time'] % STEP or b['closeTime'] != b['time']+STEP:
            raise ValueError('EMA20只接受五分钟K线')
        if any(not math.isfinite(b[k]) or b[k] <= 0 for k in ('open','high','low','close')):
            raise ValueError('EMA20行情价格无效')
        if b['high'] < max(b['open'],b['close'],b['low']) or b['low'] > min(b['open'],b['close']):
            raise ValueError('EMA20行情高低价无效')

    def mark(self, price, at):
        from app.domain.strategy_comparison import equity
        a = self.account
        self.state['price'], self.state['observed_at'] = price, at
        value = equity(a, price)
        a['peak'] = max(a['peak'],value)
        a['max_drawdown_pct'] = max(a['max_drawdown_pct'],(1-value/a['peak'])*100)

    def _close(self, price, at, reason):
        a = self.account
        if not a['quantity']:
            return
        from app.domain.strategy_comparison import FEE
        net = a['quantity']*(price-a['entry_price'])-a['entry_fee']-abs(a['quantity'])*price*FEE
        if net < 0:
            self.state['allow_after'] = self.state['count']+25
        self.broker._close(KEY,price,at,reason)

    def _open(self, side, price, at):
        from app.domain.strategy_comparison import FEE, equity
        a = self.account
        budget = equity(a,price)
        if a['quantity'] or budget <= 0:
            return
        a['entry_price'],a['entry_equity'] = price,budget
        a['entry_fee'] = self.broker._record(KEY,side*budget/(1+FEE)/price,price,at,'entry','entry')
        a['stop'],a['extreme'] = price*(1-side*.0125),price

    def process(self, b, *, observed_at):
        self.validate(b)
        s,a = self.state,self.account
        if self.broker.state['stopped_at'] is not None or b['closeTime'] <= self.broker.state['started_at']:
            return
        if b['closed'] and b['closeTime'] > observed_at:
            raise ValueError('不能处理未来收盘的五分钟K线')
        if s['through'] is not None and b['time'] <= s['through']:
            return
        if s['current_open'] is not None and b['time'] < s['current_open']:
            return
        if s['current_open'] != b['time']:
            s['current_open'] = b['time']
            q,stop = a['quantity'],a['stop']
            if q and (1 if q>0 else -1)*(b['open']-stop) <= max(abs(b['open']),abs(stop))*1e-12:
                self._close(b['open'],b['time'],'stop')
            pending,a['pending'] = a['pending'],None
            if pending and b['time'] >= pending['effective_from']:
                if pending['kind'] == 'exit':
                    self._close(b['open'],b['time'],'signal')
                elif not a['quantity'] and s['count'] >= s['allow_after']:
                    self._open(pending['side'],b['open'],b['time'])
        q,stop = a['quantity'],a['stop']
        if q and (b['low'] <= stop+abs(stop)*1e-12 if q>0 else b['high'] >= stop-abs(stop)*1e-12):
            self._close(stop,max(b['time'],min(observed_at,b['closeTime']-1)),'stop')
        # Protection changed at this close can first execute on the NEXT bar.
        self.mark(b['close'],observed_at)
        if b['closed']:
            self._closed(b,trade=True)

    def _closed(self, b, *, trade):
        s,a = self.state,self.account
        previous = s['previous']
        consecutive = previous is not None and b['time'] == previous['time']+STEP
        mid = (b['high']+b['low'])/2
        s['center'] = mid if s['center'] is None else s['center']+2/21*(mid-s['center'])
        if not consecutive:
            s['atr'],s['atr_sum'],s['atr_count'] = None,0.,0
        if consecutive:
            tr = max(b['high']-b['low'],abs(b['high']-previous['close']),abs(b['low']-previous['close']))
            if s['atr_count'] < 14:
                s['atr_sum'] += tr
                s['atr_count'] += 1
                if s['atr_count'] == 14:
                    s['atr'] = s['atr_sum']/14
            else:
                s['atr'] = (s['atr']*13+tr)/14
        width = s['atr']
        upper = s['center']+4*width if width is not None else None
        lower = s['center']-4*width if width is not None else None
        span = b['high']-b['low']
        s['range_ema'] = span if s['range_ema'] is None else s['range_ema']+2/56*(span-s['range_ema'])
        prior_mean = sum(s['ranges'])/48 if len(s['ranges'])==48 else None
        s['ranges'] = (s['ranges']+[s['range_ema']])[-48:]
        bucket = b['time']//3_600_000
        if bucket != s['higher_bucket']:
            s['higher_bucket'],s['higher_bars'] = bucket,0
        s['higher_bars'] += 1
        if b['closeTime']%3_600_000==0 and s['higher_bars']==12:
            if s['higher_last_end'] is None or b['closeTime']!=s['higher_last_end']+3_600_000:
                s['higher_count'],s['higher_sum'],s['higher_ema'] = 0,0.,None
            if s['higher_count'] < 50:
                s['higher_sum'] += b['close']
                s['higher_count'] += 1
                if s['higher_count']==50:
                    s['higher_ema'] = s['higher_sum']/50
            else:
                s['higher_ema'] += 2/51*(b['close']-s['higher_ema'])
            s['higher_last_end'] = b['closeTime']
        raw = 0
        if previous and s['upper'] is not None and upper is not None:
            raw = 1 if previous['close']<=s['upper'] and b['close']>upper else -1 if previous['close']>=s['lower'] and b['close']<lower else 0
        index = s['count']
        if trade and index >= 650 and width is not None and width > 0:
            q = a['quantity']
            side = 1 if q>0 else -1 if q<0 else 0
            if s['waiting'] and index-s['origin']>2:
                s['waiting'] = 0
            if raw:
                near = raw*(b['close']-s['center'])<=7*width
                if s['waiting'] and s['waiting']!=raw:
                    s['waiting']=0
                if side!=raw and not s['waiting'] and near:
                    s['waiting'],s['origin'] = raw,index
                    s['edge'] = max(b['open'],b['close']) if raw>0 else min(b['open'],b['close'])
            d = s['waiting']
            if d:
                body_edge = max(previous['open'],previous['close']) if d>0 else min(previous['open'],previous['close'])
                qualified = prior_mean is not None and s['range_ema']>=prior_mean and s['higher_ema'] is not None and d*(b['close']-s['higher_ema'])>0 and d*(b['close']-body_edge)>=.1*width
                if index-s['origin']>=1 and not side and d*(b['close']-s['edge'])>0 and d*(b['close']-s['center'])>4*width and d*(b['close']-s['center'])<=7*width and qualified:
                    a['pending']=dict(kind='entry',side=d,effective_from=b['closeTime'])
                    s['waiting']=0
            if side:
                opposite = b['close']<lower and previous['close']<s['lower'] if side>0 else b['close']>upper and previous['close']>s['upper']
                if opposite:
                    a['pending']=dict(kind='exit',effective_from=b['closeTime'])
                a['extreme'] = max(a['extreme'],b['high']) if side>0 else min(a['extreme'],b['low'])
                gain = max(0.,side*(a['extreme']-a['entry_price']))
                threshold = a['entry_price']*.03
                if gain>=threshold or abs(gain-threshold)<=max(gain,threshold)*1e-12:
                    candidate = a['entry_price']+side*gain*(1-.85)
                    if side*(candidate-a['stop'])>0:
                        a['stop']=candidate
        s['count']+=1
        s['previous']={k:b[k]for k in ('time','open','close')}
        s['upper'],s['lower'],s['through'] = upper,lower,b['time']
