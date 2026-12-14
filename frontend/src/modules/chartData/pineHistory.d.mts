import type {ChartBars,ChartBar} from '../chartWorkspace/generatedContracts'
export function validatePineHistoryPage(data:ChartBars,options:{start:number;end:number;previous?:ChartBar;requireOhlc?:boolean}):{bars:ChartBar[];nextStart?:number|null;covered:boolean}
