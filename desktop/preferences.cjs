const crypto = require('node:crypto');
const { computerName, profile } = require('../shared/profile.cjs');
const DEVICE_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
class ClientPreferences {
  constructor({ read, write, encrypt, decrypt, validateEndpoint, validateDirect }) { Object.assign(this, { read, write, encrypt, decrypt, validateEndpoint, validateDirect }); }
  cardRoutes(value={}) {
    const routes=[];for(const address of [value.address,...(value.endpoints||[])])if(address)try{const target=this.destination({address,endpoint:value.endpoint});if(!routes.some(r=>r.key===target.key))routes.push(target);}catch{}
    return routes;
  }
  card(value={}) {
    const routes=this.cardRoutes(value),cards=this.read().computerCards||{};
    const pair = DEVICE_ID.test(value.deviceId || '')
      ? Object.entries(cards).find(([key, card]) => key === value.deviceId || card.deviceId === value.deviceId)
      : Object.entries(cards).find(([, card]) => card.routes?.some(route => routes.some(target => target.key === route.key)));
    return pair ? { ...pair[1], _key: pair[0] } : undefined;
  }
  rememberComputer(value={},route={}) {
    const input={...value,...route},routes=this.cardRoutes(input),validId=DEVICE_ID.test(value.deviceId||'');
    if(!validId&&!routes.length)return;
    const saved=this.read(), cards={...(saved.computerCards||{})};
    const byAddress=this.card({...input,deviceId:undefined});
    const old=this.card(input)||(validId&&!byAddress?.deviceId?byAddress:undefined)||{};
    const key=validId?value.deviceId:old.deviceId||old._key||routes[0].key;
    const observed = new Set(routes.map(route => route.key));
    const primary = routes[0];
    const ordered = [...(old.routes||[]).filter(route => !observed.has(route.key)), ...routes.slice(1), ...(primary ? [primary] : [])];
    const record={...old,...(validId?{deviceId:value.deviceId}:{}),routes:ordered.slice(-20)};
    delete record._key;
    if(typeof value.name==='string')record.name=value.name.slice(0,60);
    const hostname = computerName(value.computerName);
    if(hostname)record.computerName=hostname;
    if(value.appVersion!==undefined)record.appVersion=profile(value).appVersion;
    if(value.avatar!==undefined)record.avatar=profile(value).avatar;
    if(value.preview!==undefined){if(typeof value.preview!=='string'||value.preview.length>90000||!/^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(value.preview))throw new Error('Invalid desktop preview.');if(value.previewKind==='wallpaper'){let unchanged=false;try{unchanged=old.previewKind==='wallpaper'&&!!old.preview&&this.decrypt(old.preview)===value.preview;}catch{}if(!unchanged){record.preview=this.encrypt(value.preview);record.previewAt=Date.now();}record.previewKind='wallpaper';}}
    const patch = {};
    let routesReassigned = false;
    if (validId) {
      const owners = new Map(record.routes.map(route => [route.key, { deviceId:value.deviceId, route }]));
      for (const [otherKey, other] of Object.entries(cards)) {
        if (otherKey === key || !other.deviceId) continue;
        const remaining = (other.routes || []).filter(route => {
          if (!observed.has(route.key)) return true;
          owners.set(route.key, { deviceId:other.deviceId, route });
          return false;
        });
        if (remaining.length !== (other.routes || []).length) {
          cards[otherKey] = { ...other, routes: remaining };
          routesReassigned = true;
        }
      }
      for (const field of ['favorites', 'connectionHistory']) {
        const records = saved[field] || [];
        const updated = records.map(item => {
          if (item.deviceId) return item;
          const owner = this.cardRoutes(item).map(route => owners.get(route.key)).find(Boolean);
          return owner ? { ...item, deviceId:owner.deviceId } : item;
        });
        if (updated.some((item,index) => item !== records[index])) patch[field] = updated;
      }
      const passwords = { ...saved.connectionPasswords };
      for (const [routeKey, { deviceId, route }] of owners) {
        if (!passwords[routeKey]) continue;
        const passwordKey = this.passwordKey(route, deviceId);
        passwords[passwordKey] ||= passwords[routeKey];
        delete passwords[routeKey];
        patch.connectionPasswords = passwords;
      }
    }
    if(JSON.stringify(record)===JSON.stringify(cards[key])&&!Object.keys(patch).length&&!routesReassigned)return;
    if(old._key&&old._key!==key)delete cards[old._key];
    cards[key]=record;for(const id of Object.keys(cards).slice(0,Math.max(0,Object.keys(cards).length-200)))delete cards[id];
    this.write({...patch,computerCards:cards});return true;
  }
  decorate(value={},route={}) {
    const input={...value,...route},card=this.card(input)||{},keys=new Set([...this.cardRoutes(input),...(card.routes||[])].map(r=>r.key));
    const favorite=(this.read().favorites||[]).find(f=>{try{return f.name!==f.address&&(f.deviceId?f.deviceId===card.deviceId:keys.has(this.destination(f).key));}catch{return false;}});
    let preview='';try{if(card.preview&&card.previewKind==='wallpaper'){this.previewCache||=new Map();if(!this.previewCache.has(card.preview)){this.previewCache.set(card.preview,this.decrypt(card.preview));if(this.previewCache.size>200)this.previewCache.delete(this.previewCache.keys().next().value);}preview=this.previewCache.get(card.preview);}}catch{}
    const original = this.cardRoutes(input)[0];
    const knownRoute = original ? card.routes?.findLast(candidate => candidate.endpoint === original.endpoint) : card.routes?.at(-1);
    const preferred = knownRoute && (!original || knownRoute.key !== original.key) ? knownRoute : original;
    const resolved = preferred ? {type:preferred.endpoint?'id':'lan',address:preferred.address,endpoint:preferred.endpoint} : value.route||null;
    return {...value,...(value.address&&resolved?{address:resolved.address}:{}),routeChanged:!!(value.routeChanged||original&&preferred&&original.key!==preferred.key),computerName:computerName(value.computerName)||card.computerName||'',appVersion:typeof value.appVersion==='string'?profile(value).appVersion:card.appVersion||'',category:card.category||'',pinned:card.pinned===true,pinKey:card._key||'',pinRank:card.pinRank||0,deviceId:value.deviceId||card.deviceId,route:resolved,displayName:card.alias||favorite?.name||card.name||value.name||value.address||'',avatar:card.avatar!==undefined?card.avatar:value.avatar||'',preview,previewAt:card.previewAt};
  }
  pinComputer(value,pinned) {
    if(typeof pinned!=='boolean')throw new Error('Invalid pin setting.');
    const previous=this.card(value);this.rememberComputer({...value,name:previous?.name||value.name,preview:undefined});const old=this.card(value);if(!old)throw new Error('Computer not found.');
    const cards={...(this.read().computerCards||{})};cards[old._key]={...old,pinned};if(pinned&&!old.pinned)cards[old._key].pinRank=Math.max(0,...Object.values(cards).map(c=>c.pinRank||0))+1;delete cards[old._key]._key;this.write({computerCards:cards});return this.decorate(value);
  }
  reorderComputers(order) {
    const pinned=this.computers().filter(c=>c.pinned).map(c=>c.pinKey);
    if(!Array.isArray(order)||order.length!==pinned.length||new Set(order).size!==order.length||order.some(key=>!pinned.includes(key)))throw new Error('Pinned list changed. Try again.');
    const cards={...(this.read().computerCards||{})};order.forEach((key,index)=>{cards[key]={...cards[key],pinRank:index};});this.write({computerCards:cards});
  }
  renameComputer(value,name,category) {
    if(category!==undefined&&(typeof category!=='string'||category.trim().length>60))throw Error('Invalid collection name.');
    if(typeof name!=='string'||name.trim().length>60)throw new Error('Enter a valid computer name.');
    const previous=this.card(value);this.rememberComputer({...value,name:previous?.name||value.name,preview:undefined});const old=this.card(value);if(!old)throw new Error('Computer not found.');
    const cards={...(this.read().computerCards||{})},key=old._key;cards[key]={...old,alias:name.trim(),...(category!==undefined?{category:category.trim()}: {})};delete cards[key]._key;
    const keys=new Set((old.routes||[]).map(r=>r.key));const favorites=(this.read().favorites||[]).map(f=>{try{return (f.deviceId?f.deviceId===old.deviceId:keys.has(this.destination(f).key))?{...f,name:name.trim()||f.address}:f;}catch{return f;}});
    this.write({computerCards:cards,favorites});return this.decorate(value);
  }
  fixedPassword() { const value = this.read().fixedPassword; return value ? this.decrypt(value) : ''; }
  unattended() { return this.read().unattended === true && !!this.fixedPassword(); }
  canAutoApprove(fixedPasswordAuthenticated) { return fixedPasswordAuthenticated === true && this.unattended(); }
  setUnattended(enabled) {
    if (typeof enabled !== 'boolean' || (enabled && !this.fixedPassword())) throw new Error('Save a fixed password before enabling unattended access.');
    this.write({ unattended: enabled }); return enabled;
  }
  setFixedPassword(value) {
    if (typeof value !== 'string' || (value.length && value.length < 8) || value.length > 128) throw new Error('Use 8 to 128 characters, or leave empty for random passwords.');
    this.write({ fixedPassword: value ? this.encrypt(value) : null, ...(value ? {} : { unattended: false }) }); return value;
  }
  list() { return (this.read().favorites || []).map(({ id, name, address, endpoint, shortcut, deviceId }) => this.decorate({ id, name, address, endpoint, deviceId, shortcut: !!shortcut })); }
  get(id) {
    const record = (this.read().favorites || []).find(record => record.id === id);
    if (!record) throw new Error('Saved connection not found.');
    return { ...this.decorate(record), password: record.password ? this.decrypt(record.password) : '', serverKey: record.serverKey ? this.decrypt(record.serverKey) : '' };
  }
  destination(value) {
    if (typeof value?.address !== 'string' || !value.address.trim()) throw new Error('Enter a remote ID or LAN IP first.');
    const address = value.address.replace(/\s/g,''), direct = !/^\d{9}$/.test(address);
    const endpoint = direct ? (this.validateDirect(address), '') : this.validateEndpoint(value.endpoint);
    const canonical = direct ? address.replace(/:8788$/,'') : address;
    return { address, endpoint, key: JSON.stringify([canonical,endpoint]) };
  }
  remember(enabled) { if (typeof enabled !== 'boolean') throw new Error('Invalid password preference.'); this.write({rememberPasswords:enabled,...(!enabled?{connectionPasswords:{}}:{})}); return enabled; }
  passwordKey(target, deviceId) { return deviceId ? JSON.stringify(['device', deviceId, target.endpoint]) : target.key; }
  recall(value) {
    const target=this.destination(value),saved=this.read();
    if(saved.rememberPasswords===false)return '';
    const owner=this.card(target)?.deviceId, deviceId=value.deviceId||owner;
    const legacy=!owner||owner===deviceId?saved.connectionPasswords?.[target.key]:undefined;
    const encrypted=saved.connectionPasswords?.[this.passwordKey(target,deviceId)] || legacy;
    return encrypted ? this.decrypt(encrypted) : '';
  }
  attempt(value) {
    const target=this.destination(value), password=value.password;
    if (typeof password !== 'string' || password.length>128) throw new Error('Invalid connection password.');
    if (this.read().rememberPasswords === false || !password) return;
    const deviceId=this.card({...target,deviceId:value.deviceId})?.deviceId,key=this.passwordKey(target,deviceId);
    const cache={...(this.read().connectionPasswords||{})}; delete cache[key]; cache[key]=this.encrypt(password);
    for(const key of Object.keys(cache).slice(0,Math.max(0,Object.keys(cache).length-200)))delete cache[key];
    this.write({connectionPasswords:cache});
  }
  history() { return (this.read().connectionHistory||[]).map(({id,address,endpoint,name,at,count,deviceId})=>this.decorate({id,address,endpoint,name,at,count,deviceId})); }
  computers(){
    const rows=[];
    for(const record of [...this.list().map(r=>({...r,saved:true,at:0})),...this.history().map(r=>({...r,saved:false}))]){
      const key=this.destination(record).key,existing=rows.find(r=>r.deviceId&&record.deviceId?r.deviceId===record.deviceId:r.keys.has(key));
      if(existing){existing.at=Math.max(existing.at||0,record.at||0);existing.pinned=existing.pinned||record.pinned;existing.keys.add(key);if(!existing.deviceId)existing.deviceId=record.deviceId;}
      else rows.push({...record,keys:new Set([key])});
    }
    return rows.sort((a,b)=>Number(b.pinned)-Number(a.pinned)||(a.pinned&&b.pinned?a.pinRank-b.pinRank:0)||(b.at||0)-(a.at||0)||Number(b.saved)-Number(a.saved)||a.name.localeCompare(b.name)).map(({keys,...record})=>record);
  }
  namedLanComputers() {
    return Object.values(this.read().computerCards||{}).flatMap(card => {
      const name = computerName(card.computerName), route = card.routes?.findLast(route => !route.endpoint);
      return name&&route&&DEVICE_ID.test(card.deviceId||'') ? [{ name, deviceId:card.deviceId, address:route.address }] : [];
    });
  }
  connected(value) {
    const target=this.destination(value), history=this.read().connectionHistory||[], deviceId=this.card({...target,deviceId:value.deviceId})?.deviceId;
    const matches = record => deviceId&&record.deviceId ? deviceId===record.deviceId&&target.endpoint===record.endpoint : this.destination(record).key===target.key;
    const previous=history.find(matches);
    const record={...target,...(deviceId?{deviceId}:{}),id:previous?.id||crypto.randomUUID(),name:String(value.name||previous?.name||target.address).slice(0,60),at:Math.max(Date.now(),(history[0]?.at||0)+1),count:(previous?.count||0)+1};
    this.write({connectionHistory:[record,...history.filter(record=>!matches(record))].slice(0,200)}); return this.history();
  }
  saveHistory(id) { const h=this.history().find(h=>h.id===id); if(!h)throw new Error('Connection history entry not found.');return this.save({...h,password:this.recall(h)}); }
  clearHistory() { this.write({connectionHistory:[]}); return []; }
  save(value) {
    const { password = '', serverKey = '' } = value || {};
    const destination=this.destination(value),{address:target,endpoint}=destination;
    const deviceId=this.card({...destination,deviceId:value.deviceId})?.deviceId;
    if(value.name!=null&&typeof value.name!=='string')throw new Error('Enter a valid computer name and password.');
    const favorites = this.read().favorites || [];
    const existing = favorites.find(record => deviceId&&record.deviceId ? deviceId===record.deviceId&&endpoint===record.endpoint : this.destination(record).key===destination.key);
    const name=value.name?.trim()||existing?.name||target;
    if (typeof name !== 'string' || name.length > 60 || typeof password !== 'string' || password.length > 128 || typeof serverKey !== 'string' || serverKey.length > 256) throw new Error('Enter a valid computer name and password.');
    const direct=!endpoint;
    if (!existing && favorites.length >= 100) throw new Error('You can save up to 100 connections.');
    const record = { id: existing?.id || crypto.randomUUID(), name, address: target, endpoint, ...(deviceId?{deviceId}:{}), password: password ? this.encrypt(password) : existing?.password || null, serverKey: !direct && serverKey ? this.encrypt(serverKey) : existing?.serverKey || null, shortcut: existing?.shortcut || false, shortcutFile: existing?.shortcutFile || null };
    this.write({ favorites: [...favorites.filter(item => item.id !== record.id), record] });const card=this.card(record);if(card&&value.name?.trim())this.renameComputer(record,name);if(value.category!==undefined)this.renameComputer(record,name,value.category);return record.id;
  }
  remove(id) { this.get(id); this.write({ favorites: (this.read().favorites || []).filter(record => record.id !== id) }); }
  markShortcut(id) { const filename = this.shortcutName(id,true); this.write({ favorites: (this.read().favorites || []).map(record => record.id === id ? { ...record, shortcut: true, shortcutFile: filename } : record) }); }
  shortcutName(id, preferred=false) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid connection ID.');
    const record = (this.read().favorites || []).find(item => item.id === id); if (!record) throw new Error('Saved connection not found.');
    if (!preferred && record.shortcutFile && !/[<>:"/\\|?*\x00-\x1f]/.test(record.shortcutFile) && (record.shortcutFile.startsWith('Shatoot Connect - ')||record.shortcutFile.endsWith(` - Shatoot Connect (${id.slice(0,8)}).lnk`)) && record.shortcutFile.endsWith(`(${id.slice(0, 8)}).lnk`)) return record.shortcutFile;
    const name = (this.decorate(record).displayName||record.name).replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').replace(/[. ]+$/, '').slice(0, 60) || 'Computer';
    return `${name} - Shatoot Connect (${id.slice(0, 8)}).lnk`;
  }
}
module.exports = { ClientPreferences };
