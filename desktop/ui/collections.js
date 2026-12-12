window.mergeVisiblePins=(order,all)=>{const visible=new Set(order);let index=0;return all.map(id=>visible.has(id)?order[index++]:id);};
'use strict';
window.installCollectionFilter=(list,changed)=>{
 const select=document.createElement('select');select.className='collection-filter';select.setAttribute('aria-label',window.i18n.translate('Collection'));list.before(select);let names=[];
 select.onchange=changed;
 return {clear(){select.value='';},names:()=>names,sync(items){names=[...new Set(items.map(i=>i.category||'').filter(Boolean))].sort((a,b)=>a.localeCompare(b));const options=[['',window.i18n.translate('All collections')],['\u0001',window.i18n.translate('Ungrouped')],...names.map(n=>[n,n])],key=JSON.stringify(options);if(select.dataset.key!==key){const value=select.value;select.replaceChildren(...options.map(([value,text])=>{const o=document.createElement('option');o.value=value;o.textContent=text;return o;}));select.value=options.some(([v])=>v===value)?value:'';select.dataset.key=key;}select.hidden=names.length===0;},accept:item=>!select.value||(select.value==='\u0001'?!item.category:item.category===select.value)};
};

window.installChatCollectionTabs = (panel, changed) => {
  const bar = document.createElement('div'), tabs = new Map();
  bar.className = 'chat-collection-tabs';
  bar.setAttribute('role', 'tablist');
  panel.before(bar);
  let selected = null, names = [], nextId = 0;

  function activate(category) {
    selected = category;
    changed();
    tabs.get(category)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  bar.addEventListener('keydown', event => {
    const buttons = [...bar.children], index = buttons.indexOf(event.target);
    const rtl = getComputedStyle(bar).direction === 'rtl';
    const step = event.key === 'ArrowRight' ? (rtl ? -1 : 1) : event.key === 'ArrowLeft' ? (rtl ? 1 : -1) : 0;
    if (index < 0 || (!step && !['Home', 'End'].includes(event.key))) return;
    event.preventDefault();
    const next = step ? (index + step + buttons.length) % buttons.length : event.key === 'Home' ? 0 : buttons.length - 1;
    buttons[next].focus();
    buttons[next].click();
  });
  bar.addEventListener('wheel', event => {
    if (event.ctrlKey || event.shiftKey || event.deltaX || !event.deltaY) return;
    const before = bar.scrollLeft;
    const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? bar.clientWidth : 1;
    bar.scrollLeft += event.deltaY * scale * (getComputedStyle(bar).direction === 'rtl' ? -1 : 1);
    if (bar.scrollLeft !== before) event.preventDefault();
  }, { passive: false });

  return {
    clear() { selected = null; },
    names: () => names,
    accept: item => selected === null || item.category === selected,
    sync(items, unread) {
      const counts = new Map([[null, 0], ['', 0]]);
      for (const { id, category } of items) {
        const count = unread[id] || 0;
        counts.set(category, (counts.get(category) || 0) + count);
        counts.set(null, counts.get(null) + count);
      }
      const tr = window.i18n.translate;
      names = [...counts.keys()].filter(Boolean).sort((a, b) => a.localeCompare(b));
      const categories = [null, '', ...names];
      if (!counts.has(selected) || !names.length) selected = null;
      const activeTabRemoved = [...tabs].some(([category, tab]) => !counts.has(category) && tab === document.activeElement);
      for (const [category, tab] of tabs) {
        if (counts.has(category)) continue;
        tab.remove();
        tabs.delete(category);
      }
      const formatCount = new Intl.NumberFormat(window.i18n.language);
      for (const [index, category] of categories.entries()) {
        let tab = tabs.get(category);
        if (!tab) {
          tab = document.createElement('button');
          tab.type = 'button';
          tab.id = 'chat-collection-tab-' + nextId++;
          tab.setAttribute('role', 'tab');
          tab.setAttribute('aria-controls', panel.id);
          tab.append(document.createElement('span'), document.createElement('span'));
          tab.firstChild.dir = 'auto';
          tab.firstChild.translate = false;
          tab.lastChild.className = 'chat-collection-count';
          tab.onclick = () => activate(category);
          tabs.set(category, tab);
        }
        const label = category === null ? tr('All collections') : category || tr('Ungrouped');
        const count = counts.get(category);
        const labelNode = tab.firstChild, badge = tab.lastChild;
        if (labelNode.textContent !== label) labelNode.textContent = label;
        tab.title = label;
        badge.hidden = !count;
        const number = count ? formatCount.format(count) : '';
        if (badge.textContent !== number) badge.textContent = number;
        tab.setAttribute('aria-selected', String(category === selected));
        tab.tabIndex = category === selected ? 0 : -1;
        if (bar.children[index] !== tab) bar.insertBefore(tab, bar.children[index] || null);
      }
      bar.setAttribute('aria-label', tr('Collection'));
      bar.hidden = !names.length;
      if (bar.hidden) {
        panel.removeAttribute('role');
        panel.removeAttribute('aria-labelledby');
      } else {
        panel.setAttribute('role', 'tabpanel');
        panel.setAttribute('aria-labelledby', tabs.get(selected).id);
        if (activeTabRemoved) tabs.get(selected).focus();
      }
    }
  };
};
