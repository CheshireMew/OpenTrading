// Read Chromium's actual selected-value glyphs. The light-DOM option is hidden
// while a customizable select is closed, so measuring that option misses bugs.
export async function auditControlAlignment(page, selector = 'body') {
  const controls = await page.evaluate(`
    const root=document.querySelector(input);
    if(!root)throw Error('Alignment root missing: '+input);
    // Wait for the geometry being audited, not the lifetime of unrelated editor
    // or decorative animations (a finite, paused animation never finishes).
    const visible=node=>node.checkVisibility({checkVisibilityCSS:true,checkOpacity:true})&&!node.closest('[inert],[data-page-dialog-inactive]');
    const round=value=>Math.round(value*100)/100;
    const bounds=rect=>[rect.x,rect.y,rect.width,rect.height].map(round);
    const layout=()=>[...root.querySelectorAll('select:not([multiple]):not([size]),select[size="1"],button,summary,[role="button"]')]
      .filter(visible).map(node=>{
        const style=getComputedStyle(node),text=[];
        if(node.tagName!=='SELECT'){
          const walker=document.createTreeWalker(node,NodeFilter.SHOW_TEXT);
          for(let child=walker.nextNode();child;child=walker.nextNode()){
            if(!child.textContent.trim()||child.parentElement.closest('svg,.sr-only,[aria-hidden="true"]'))continue;
            const range=document.createRange();range.selectNodeContents(child);
            text.push([...range.getClientRects()].map(bounds));
          }
        }
        return [bounds(node.getBoundingClientRect()),style.paddingTop,style.paddingBottom,style.borderTopWidth,style.borderBottomWidth,style.fontSize,style.lineHeight,style.alignItems,text];
      });
    let previous='',stable=0;
    const started=performance.now();
    while(stable<2){
      await new Promise(requestAnimationFrame);
      const current=JSON.stringify(layout());
      stable=current===previous?stable+1:0;previous=current;
      if(performance.now()-started>2000)throw Error('Control and text layout did not stabilize within 2 seconds: '+input);
    }
    document.querySelectorAll('[data-select-alignment]').forEach(node=>node.removeAttribute('data-select-alignment'));
    const fields=[...root.querySelectorAll('select:not([multiple]):not([size]),select[size="1"]')]
      .filter(node=>node.checkVisibility({checkVisibilityCSS:true,checkOpacity:true})&&!node.closest('[inert],[data-page-dialog-inactive]'))
      .map((node,index)=>{
        const id='field-'+index;node.setAttribute('data-select-alignment',id);
        const rect=node.getBoundingClientRect(),style=getComputedStyle(node);
        return {id,label:node.getAttribute('aria-label')||node.id||node.className||node.selectedOptions[0]?.textContent,
          component:node.__vueParentComponent?.type.__file?.split('/').pop()??'native',
          value:node.selectedOptions[0]?.textContent??'',bounds:[rect.x,rect.y,rect.width,rect.height],
          display:style.display,align:style.alignItems,font:style.fontSize,lineHeight:style.lineHeight};
      });
    const buttons=[];
    for(const node of root.querySelectorAll('button,summary,[role="button"]')){
      if(!node.checkVisibility({checkVisibilityCSS:true,checkOpacity:true})||node.closest('[inert],[data-page-dialog-inactive]'))continue;
      const box=node.getBoundingClientRect(),style=getComputedStyle(node);
      if(box.height>56||box.width<2||box.height<2)continue;
      const ranges=[],walker=document.createTreeWalker(node,NodeFilter.SHOW_TEXT);
      for(let text=walker.nextNode();text;text=walker.nextNode()){
        if(!text.textContent.trim()||text.parentElement.closest('svg,.sr-only,[aria-hidden="true"]')||getComputedStyle(text.parentElement).visibility!=='visible')continue;
        const range=document.createRange();range.selectNodeContents(text);
        for(const rect of range.getClientRects())if(rect.width>2&&rect.height>2)ranges.push(rect);
      }
      if(!ranges.length)continue;
      const top=Math.min(...ranges.map(rect=>rect.top)),bottom=Math.max(...ranges.map(rect=>rect.bottom));
      if(bottom-top>Number.parseFloat(style.lineHeight)*1.4)continue;
      const contentTop=box.top+parseFloat(style.borderTopWidth)+parseFloat(style.paddingTop),
        contentBottom=box.bottom-parseFloat(style.borderBottomWidth)-parseFloat(style.paddingBottom);
      const offset=(top+bottom-contentTop-contentBottom)/2;
      buttons.push({label:(node.getAttribute('aria-label')||node.textContent).trim().slice(0,90),class:node.className,
        offset:Math.round(offset*100)/100,...(Math.abs(offset)>2?{problem:'button text is not vertically centered'}:{})});
    }
    return {fields,buttons};
  `, selector)
  const { fields, buttons } = controls
  if (!fields.length) return { checked: 0, measured: 0, buttonsChecked: buttons.length, issues: buttons.filter(button => button.problem), fields: [] }
  const { root } = await page.command('DOM.getDocument', { depth: -1, pierce: true })
  const selected = new Map()
  const children = node => [...node.children ?? [], ...node.shadowRoots ?? []]
  const walk = node => {
    const key = node.attributes?.indexOf('data-select-alignment') ?? -1
    if (key >= 0) selected.set(node.attributes[key + 1], node)
    for (const child of children(node)) walk(child)
  }
  walk(root)
  const findValue = node => {
    if (node.attributes?.includes('-internal-select-inner-element')) return node
    for (const child of children(node)) { const found = findValue(child); if (found) return found }
  }
  const textNodes = node => node.nodeName === '#text' ? [node] : children(node).flatMap(textNodes)
  const measured = await Promise.all(fields.map(async field => {
    if (!field.value.trim()) return { ...field, empty: true }
    const select = selected.get(field.id), value = select && findValue(select)
    if (!value) return { ...field, problem: 'selected value is not measurable' }
    const results = await Promise.all(textNodes(value).map(node => page.command('DOM.getContentQuads', { nodeId: node.nodeId })))
    const quads = results.flatMap(result => result.quads).filter(quad => quad[5] > quad[1] && quad[2] > quad[0])
    if (!quads.length) return { ...field, problem: 'selected text has no rendered bounds' }
    const top = Math.min(...quads.flatMap(quad => [quad[1], quad[3], quad[5], quad[7]]))
    const bottom = Math.max(...quads.flatMap(quad => [quad[1], quad[3], quad[5], quad[7]]))
    const left = Math.min(...quads.flatMap(quad => [quad[0], quad[2], quad[4], quad[6]]))
    const offset = (top + bottom) / 2 - (field.bounds[1] + field.bounds[3] / 2)
    return { ...field, offset: Math.round(offset * 100) / 100, inset: Math.round((left - field.bounds[0]) * 100) / 100,
      ...(Math.abs(offset) > 2 ? { problem: 'selected text is not vertically centered' } : {}) }
  }))
  return { checked: fields.length, measured: measured.filter(field => field.offset !== undefined).length, buttonsChecked: buttons.length,
    issues: [...measured.filter(field => field.problem), ...buttons.filter(button => button.problem)], fields: measured }
}
