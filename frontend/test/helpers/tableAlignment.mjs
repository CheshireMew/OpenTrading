export async function auditTableAlignment(page, root = '#app') {
  return page.evaluate(`
    const root=document.querySelector(input),bad=[];
    let headers=0,dataCells=0,values=0;
    const visible=node=>!node.closest('.sr-only')&&node.checkVisibility({checkVisibilityCSS:true,checkOpacity:true});
    function inspect(node){
      if(!visible(node)||!node.textContent.trim())return;
      const style=getComputedStyle(node),text=node.textContent.trim().slice(0,80);
      if(!['left','start','-webkit-auto'].includes(style.textAlign))bad.push({tag:node.tagName,text,alignment:style.textAlign});
      // Direct cell text must start at the column's padded left edge. Buttons,
      // icons and sparklines retain their own internal spacing.
      const direct=[...node.childNodes].find(child=>child.nodeType===Node.TEXT_NODE&&child.textContent.trim());
      const before=getComputedStyle(node,'::before').content;
      if(direct&&(!before||['none','normal','""'].includes(before))){
        const range=document.createRange();range.selectNodeContents(direct);
        const box=[...range.getClientRects()].find(box=>box.width>0&&box.height>0);
        if(box){const expected=node.getBoundingClientRect().left+parseFloat(style.paddingLeft)+parseFloat(style.borderLeftWidth);if(Math.abs(box.left-expected)>2)bad.push({tag:node.tagName,text,offset:box.left-expected})}
      }
    }
    for(const cell of root.querySelectorAll('th,td')){
      if(!visible(cell)||cell.colSpan>1)continue;
      if(cell.tagName==='TH')headers++;else dataCells++;
      inspect(cell);
    }
    for(const value of root.querySelectorAll('.cw-book-columns>span,.cw-book-row>span,.market-list-value,.signal-compact-list time,.distribution-row>span,dl>dd')){
      if(!visible(value))continue;values++;inspect(value);
    }
    return {headers,dataCells,values,bad};
  `, root)
}
