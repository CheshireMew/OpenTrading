import { getDrawingType, type DrawingTypeKey } from '@luxalgo/vela'
import { DATE_RANGE, LONG_POSITION, PRICE_RANGE, SHORT_POSITION, registerDrawingToolVariants } from './drawingToolVariants'

type ToolSection = { label: string; tools: DrawingTypeKey[] }
type ToolGroup = { id: string; label: string; sections: ToolSection[] }

// Group and section order follows the TradingView drawing toolbar. Keep the
// catalog explicit: enabling every Vela extension also adds unrelated geometry
// and harmonic groups that are absent from the reference toolbar.
// https://www.tradingview.com/support/solutions/43000703396/
export const drawingToolGroups: ToolGroup[] = [
  { id: 'lines-channels-pitchforks', label: 'Trend tools', sections: [
    { label: 'Lines', tools: ['trendline', 'ray', 'infoline', 'extendedline', 'trendangle', 'hline', 'hray', 'vline', 'crossline'] },
    { label: 'Channels', tools: ['parallelchannel', 'regressionchannel', 'flattopbottom', 'disjointchannel'] },
    { label: 'Pitchforks', tools: ['pitchfork', 'schiffpitchfork', 'modifiedschiffpitchfork', 'insidepitchfork'] },
  ] },
  { id: 'fibonacci-gann', label: 'Gann and Fibonacci tools', sections: [
    { label: 'Fibonacci', tools: ['fibretracement', 'fibextensiontrend', 'fibchannel', 'fibtimezones', 'fibspeedfan', 'trendfibtime', 'fibcircles', 'fibspiral', 'fibarcs', 'fibwedge'] },
    { label: 'Gann', tools: ['gannbox', 'gannsquare', 'gannfan'] },
  ] },
  { id: 'patterns-waves-harmonics', label: 'Patterns', sections: [
    { label: 'Patterns', tools: ['xabcd', 'cypher', 'headshoulders', 'abcd'] },
    { label: 'Elliott Waves', tools: ['elliottimpulse', 'elliottcorrection'] },
  ] },
  { id: 'measurements', label: 'Forecasting and measurement tools', sections: [
    { label: 'Projection', tools: [LONG_POSITION, SHORT_POSITION] },
    { label: 'Volume-based', tools: ['anchoredvwap', 'fixedrangevp'] },
    { label: 'Measurer', tools: [PRICE_RANGE, DATE_RANGE, 'datepricerange'] },
  ] },
  { id: 'brushes-arrows-shapes', label: 'Geometric shapes', sections: [
    { label: 'Brushes', tools: ['freehand', 'highlighter'] },
    { label: 'Arrows', tools: ['arrow', 'arrowmarkup', 'arrowmarkdown'] },
    { label: 'Shapes', tools: ['box', 'rotatedrect', 'path', 'circle', 'ellipse', 'polyline', 'triangle', 'arc', 'curve'] },
  ] },
  { id: 'text', label: 'Annotation tools', sections: [
    { label: 'Text & Notes', tools: ['text', 'note', 'pricenote', 'callout', 'comment', 'pricelabel', 'signpost'] },
  ] },
  { id: 'icons', label: 'Icons', sections: [
    { label: 'Icons', tools: ['iconstamp', 'flagmark'] },
  ] },
]

export function workspaceDrawingOptions() {
  registerDrawingToolVariants()
  return { groups: drawingToolGroups.map(group => {
    const sections = group.sections.map(section => ({ ...section, tools: section.tools.filter(type => !!getDrawingType(type)) }))
      .filter(section => section.tools.length > 0)
    return { id: group.id, label: group.label, tools: sections.flatMap(section => section.tools), sections }
  }).filter(group => group.tools.length > 0) }
}
