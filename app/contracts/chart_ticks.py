"""Count-based market data retains venue IDs even at identical timestamps."""
from typing import Literal
from pydantic import BaseModel,ConfigDict,Field
from app.contracts.chart_workspace import ChartBar,ChartSymbol

TradeId=str
TickTimeframe=Literal['1T','10T','100T','1000T']


class ChartTrade(BaseModel):
    model_config=ConfigDict(frozen=True,extra='forbid')
    id:TradeId=Field(pattern=r'^(0|[1-9]\d{0,18})$')
    time:int=Field(ge=0)
    price:float=Field(gt=0,allow_inf_nan=False)
    quantity:float=Field(gt=0,allow_inf_nan=False)
    quoteQuantity:float=Field(ge=0,allow_inf_nan=False)
    buyerMaker:bool


class ChartTrades(BaseModel):
    symbol:ChartSymbol
    trades:list[ChartTrade]
    source:Literal['binance:individual-trades']='binance:individual-trades'
    observed_at:int
    next_before:TradeId|None=None
    next_after:TradeId|None=None
    history_exhausted:bool=False


class ChartTickBar(ChartBar):
    model_config=ConfigDict(frozen=True,extra='forbid')
    key:str
    firstTradeId:TradeId
    lastTradeId:TradeId
    tradeCount:int=Field(ge=1,le=1000)
    buyVolume:float=Field(ge=0,allow_inf_nan=False)
    sellVolume:float=Field(ge=0,allow_inf_nan=False)


class ChartTickBars(BaseModel):
    symbol:ChartSymbol
    timeframe:TickTimeframe
    bars:list[ChartTickBar]
    source:Literal['binance:individual-trades','binance:individual-and-aggregate-trades']
    observed_at:int
    next_before:TradeId|None=None
    next_after:TradeId|None=None
    history_exhausted:bool=False
