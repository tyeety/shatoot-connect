const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { ClientPreferences } = require('../desktop/preferences.cjs');
function fixture() {
  let stored = {}; const secrets = new Map();
  const options = { read: () => structuredClone(stored), write: patch => stored = { ...stored, ...patch },
    encrypt: value => { const key = crypto.randomUUID(); secrets.set(key, value); return key; }, decrypt: key => secrets.get(key),
    validateEndpoint: endpoint => { if (!endpoint.startsWith('wss://')) throw Error('Invalid endpoint'); return endpoint; },
    validateDirect: address => { if (!/^192\.168\.\d+\.\d+(?::\d+)?$/.test(address)) throw Error('Invalid LAN IP'); return address; } };
  return { preferences: new ClientPreferences(options), storage: () => stored };
}
test('combined computers deduplicate saved/recent destinations and sort every row by its last connection',()=>{
  const {preferences:p}=fixture();p.save({address:'192.168.1.10:8788',name:'Saved',password:'secret'});p.connected({address:'192.168.1.10'});p.connected({address:'192.168.1.11',name:'Recent'});
  let rows=p.computers();assert.equal(rows.length,2);assert.equal(rows.filter(r=>r.saved).length,1);assert.equal(rows.find(r=>r.saved).address,'192.168.1.10:8788');
  assert.equal(rows[0].address,'192.168.1.11');assert.equal(rows[0].saved,false);
  const savedAt=rows.find(r=>r.saved).at;p.connected({address:'192.168.1.10'});rows=p.computers();assert.equal(rows[0].saved,true);assert.ok(rows[0].at>=savedAt);
  p.save({address:'192.168.1.11',name:'Now saved'});assert.equal(p.computers().length,2);assert.ok(p.computers().every(r=>r.saved));
});

test('connection pins persist across save, identity resolution and new connections without losing names or credentials',()=>{
  const {preferences:p,storage}=fixture(),first={address:'192.168.1.10'},second={address:'192.168.1.11'};
  p.attempt({...first,password:'keep-password'});p.connected(first);p.connected(second);
  p.pinComputer(first,true);assert.equal(p.computers()[0].address,first.address);assert.equal(p.computers()[0].pinned,true);
  const id=p.save({...first,name:'My office'});p.connected(second);assert.equal(p.computers()[0].saved,true);assert.equal(p.computers()[0].displayName,'My office');assert.equal(p.recall(first),'keep-password');
  const deviceId=crypto.randomUUID();p.rememberComputer({deviceId,name:'Published name'},{address:'192.168.1.10:8788'});
  const reopened=new ClientPreferences(p);assert.equal(reopened.decorate({deviceId}).pinned,true);assert.equal(reopened.computers()[0].pinned,true);assert.equal(reopened.get(id).name,'My office');
  reopened.pinComputer({deviceId},false);assert.equal(reopened.computers()[0].address,second.address);assert.equal(reopened.computers().find(r=>r.saved).pinned,false);assert.equal(Object.values(storage().computerCards).length,1);
  assert.throws(()=>p.pinComputer(first,'yes'),/Invalid pin/);
});

test('manual connection order persists across reconnect, address identity migration and saving a recent computer',()=>{
  const{preferences:p}=fixture(),first={address:'192.168.1.20'},second={address:'192.168.1.21'},third={address:'192.168.1.22'};
  p.connected(first);p.connected(second);p.connected(third);p.pinComputer(first,true);p.pinComputer(second,true);
  let pinned=p.computers().filter(c=>c.pinned);p.reorderComputers(pinned.map(c=>c.pinKey).reverse());p.connected(first);p.save({...second,name:'Second'});
  const deviceId=crypto.randomUUID();p.rememberComputer({deviceId,name:'First'},{...first});const reopened=new ClientPreferences(p);
  assert.deepEqual(reopened.computers().map(c=>c.address),[second.address,first.address,third.address]);
  pinned=reopened.computers().filter(c=>c.pinned);assert.equal(pinned[1].pinKey,deviceId);
  for(const order of [[pinned[0].pinKey],[pinned[0].pinKey,pinned[0].pinKey],['__proto__',pinned[1].pinKey],null])assert.throws(()=>reopened.reorderComputers(order),/Pinned list changed/);
  reopened.reorderComputers(pinned.map(c=>c.pinKey).reverse());assert.equal(reopened.computers()[0].address,first.address);
});
test('a chosen computer nickname survives resaving credentials and keeps the shortcut identity',()=>{
  const{preferences}=fixture();const id=preferences.save({name:'دفتر مرکزی',address:'192.168.1.10',password:'secret'});preferences.markShortcut(id);const shortcut=preferences.shortcutName(id);
  preferences.save({address:'192.168.1.10',password:'new-secret'});assert.equal(preferences.get(id).name,'دفتر مرکزی');
  preferences.save({...preferences.get(id),name:'حسابداری'});assert.equal(preferences.get(id).name,'حسابداری');assert.equal(preferences.get(id).password,'new-secret');assert.equal(preferences.shortcutName(id),shortcut);
});
test('fixed credentials and favorites are stored only through the encryption boundary', () => {
  const { preferences, storage } = fixture();
  preferences.setFixedPassword('fixed-secret-123');
  const id = preferences.save({ name: 'Office', address: '123 456 789', password: 'remote-secret', endpoint: 'wss://office.example', serverKey: 'enrollment-secret' });
  const raw = JSON.stringify(storage());
  for (const secret of ['fixed-secret-123', 'remote-secret', 'enrollment-secret']) assert.ok(!raw.includes(secret));
  assert.equal(preferences.fixedPassword(), 'fixed-secret-123');
  assert.equal(preferences.get(id).password, 'remote-secret');
  assert.equal(preferences.get(id).serverKey, 'enrollment-secret');
  assert.ok(!JSON.stringify(preferences.list()).includes('remote-secret'));
  preferences.setFixedPassword(''); assert.equal(preferences.fixedPassword(), '');
});
test('favorites update without changing shortcut identity and reject invalid destinations', () => {
  const { preferences } = fixture();
  const value = { name: 'LAN', address: '192.168.1.10:8788', password: 'lan-password' };
  const id = preferences.save(value); preferences.markShortcut(id);
  assert.equal(preferences.save({ ...value, name: 'Renamed', password: 'new-secret' }), id);
  assert.equal(preferences.list().length, 1); assert.equal(preferences.list()[0].shortcut, true);
  assert.match(preferences.shortcutName(id), /^LAN - Shatoot Connect \([a-f0-9]{8}\)\.lnk$/);
  assert.throws(() => preferences.shortcutName('../bad'), /Invalid/);
  assert.throws(() => preferences.setFixedPassword('short'), /8 to 128/);
  assert.throws(() => preferences.save({ ...value, address: 'example.com' }), /Invalid LAN/);
  preferences.remove(id); assert.equal(preferences.list().length, 0);
});
test('legacy shortcut filenames remain findable until a name-first replacement is committed',()=>{
  const{preferences:p}=fixture(),id=p.save({name:'Office',address:'192.168.1.10'}),legacy=`Shatoot Connect - Office (${id.slice(0,8)}).lnk`;
  p.write({favorites:[{...p.get(id),shortcut:true,shortcutFile:legacy}]});
  assert.equal(p.shortcutName(id),legacy);assert.equal(p.shortcutName(id,true),`Office - Shatoot Connect (${id.slice(0,8)}).lnk`);
  p.renameComputer(p.get(id),'Saleh');assert.equal(p.shortcutName(id,true),`Saleh - Shatoot Connect (${id.slice(0,8)}).lnk`);
  p.markShortcut(id);assert.equal(p.shortcutName(id),p.shortcutName(id,true));
});
test('unattended access is opt-in and is revoked when the fixed password is removed', () => {
  const { preferences } = fixture();
  assert.equal(preferences.unattended(), false);
  assert.throws(() => preferences.setUnattended(true), /fixed password/);
  preferences.setFixedPassword('unattended-secret'); assert.equal(preferences.unattended(), false);
  preferences.setUnattended(true); assert.equal(preferences.unattended(), true);
  assert.equal(preferences.canAutoApprove(true), true);
  for (const unverified of [false, undefined, 'true', 1]) assert.equal(preferences.canAutoApprove(unverified), false);
  preferences.setFixedPassword(''); assert.equal(preferences.unattended(), false);
  preferences.setFixedPassword('another-secret'); assert.equal(preferences.unattended(), false);
});

test('password recall is encrypted, canonical for LAN, isolated by server and erased when disabled',()=>{
  const {preferences:p,storage}=fixture();p.attempt({address:'192.168.1.10:8788',password:'last-lan-secret'});
  assert.equal(p.recall({address:'192.168.1.10'}),'last-lan-secret');
  p.attempt({address:'123 456 789',endpoint:'wss://one.example',password:'one-password'});
  assert.equal(p.recall({address:'123456789',endpoint:'wss://two.example'}),'');
  assert.equal(p.recall({address:'123456789',endpoint:'wss://one.example'}),'one-password');
  assert.ok(!JSON.stringify(storage()).includes('last-lan-secret'));assert.ok(!JSON.stringify(storage()).includes('one-password'));
  p.remember(false);assert.equal(p.recall({address:'192.168.1.10'}),'');assert.deepEqual(storage().connectionPasswords,{});
  p.attempt({address:'192.168.1.10',password:'do-not-store'});p.remember(true);assert.equal(p.recall({address:'192.168.1.10'}),'');
});
test('recent connections deduplicate and can be saved directly without a separate name/password form',()=>{
  const {preferences:p}=fixture();const target={address:'192.168.1.10',password:'remembered-secret'};
  p.attempt(target);p.connected(target);p.connected({...target,address:'192.168.1.10:8788'});
  assert.equal(p.history().length,1);assert.equal(p.history()[0].count,2);const id=p.saveHistory(p.history()[0].id);assert.equal(p.get(id).password,'remembered-secret');
  const addressOnly=p.save({address:'192.168.1.11'});assert.equal(p.get(addressOnly).password,'');assert.equal(p.get(addressOnly).name,'192.168.1.11');
  p.clearHistory();assert.equal(p.history().length,0);assert.equal(p.list().length,2);
});

test('local names and encrypted offline previews follow LAN/ID identity without changing the published profile',()=>{
  const{preferences:p,storage}=fixture(),deviceId=crypto.randomUUID(),preview='data:image/jpeg;base64,YWJj';
  p.save({address:'192.168.1.20',name:'دفتر',password:'secret'});
  p.rememberComputer({preview,previewKind:'wallpaper'},{address:'192.168.1.20:8788'});
  p.rememberComputer({deviceId,name:'Amir',avatar:''},{address:'192.168.1.20'});
  assert.equal(p.decorate({deviceId,name:'Amir'}).displayName,'دفتر');assert.equal(p.decorate({deviceId}).preview,preview);assert.ok(!JSON.stringify(storage()).includes(preview));
  p.rememberComputer({deviceId,name:'Amir changed'},{address:'123456789',endpoint:'wss://one.example'});
  p.renameComputer({deviceId},'حسابداری');p.save({address:'192.168.1.20',name:'حسابداری'});assert.equal(p.decorate({deviceId}).preview,preview);
  assert.equal(p.decorate({deviceId,name:'Amir changed'}).name,'Amir changed');assert.equal(p.decorate({address:'123456789',endpoint:'wss://one.example'}).displayName,'حسابداری');assert.equal(p.list()[0].name,'حسابداری');
  p.rememberComputer({deviceId,name:'New published name',avatar:''});assert.equal(p.decorate({deviceId}).displayName,'حسابداری');assert.equal(p.decorate({deviceId}).preview,preview);
  assert.equal(p.decorate({address:'123456789',endpoint:'wss://another.example'}).preview,'');
  p.renameComputer({deviceId},'');assert.equal(p.decorate({deviceId}).displayName,'New published name');
  assert.throws(()=>p.rememberComputer({preview:'data:image/svg+xml;base64,YWJj'},{address:'192.168.1.20'}),/Invalid desktop preview/);
});

test('wallpaper cache ignores legacy screenshots and does not rewrite identical wallpaper',()=>{
 const{preferences:p,storage}=fixture(),deviceId=crypto.randomUUID(),preview='data:image/jpeg;base64,YWJj';
 p.rememberComputer({deviceId,preview},{address:'192.168.1.20'});assert.equal(p.decorate({deviceId}).preview,'');
 p.rememberComputer({deviceId,preview,previewKind:'wallpaper'});assert.equal(p.decorate({deviceId}).preview,preview);
 const before=JSON.stringify(storage());assert.equal(p.rememberComputer({deviceId,preview,previewKind:'wallpaper'}),undefined);assert.equal(JSON.stringify(storage()),before);
});
test('computer collections persist across saved cards, contact decoration and alias changes',()=>{const {preferences:p,storage}=fixture();const peer={deviceId:crypto.randomUUID(),address:'192.168.1.44',name:'Team'};p.rememberComputer(peer);p.renameComputer(peer,'Sales','Office');p.save({...peer,category:'Office'});assert.equal(p.decorate(peer).category,'Office');assert.equal(p.list()[0].category,'Office');p.renameComputer(peer,'New alias');assert.equal(p.decorate(peer).category,'Office');assert.ok(Object.values(storage().computerCards).some(c=>c.category==='Office'));assert.throws(()=>p.renameComputer(peer,'x','a'.repeat(61)));});

test('a changing LAN address keeps the computer name, identity, passwords, favorites, shortcuts and history', () => {
  const { preferences:p } = fixture();
  const old = { address:'192.168.1.44' }, current = { address:'192.168.1.56:8788' };
  const peer = { deviceId:crypto.randomUUID(), name:'Profile name', computerName:'WAREHOUSE-01' };
  const favorite = p.save({ ...old, name:'Warehouse', password:'saved-password', category:'Office' });
  p.attempt({ ...old,password:'last-password' });
  p.pinComputer(old,true);
  p.markShortcut(favorite);
  const shortcut = p.shortcutName(favorite), recent = p.connected(old)[0];
  p.rememberComputer(peer, old);
  p.rememberComputer({ ...peer, name:'New display name', computerName:undefined }, current);
  const reopened = new ClientPreferences(p);
  const record = reopened.get(favorite);
  assert.equal(record.address, current.address);
  assert.equal(record.computerName, peer.computerName);
  assert.equal(record.displayName, 'Warehouse');
  assert.equal(record.password, 'saved-password');
  assert.equal(reopened.recall(current), 'last-password');
  assert.equal(reopened.shortcutName(favorite), shortcut);
  assert.equal(reopened.decorate(peer,old).route.address, current.address);
  assert.equal(reopened.computers()[0].category, 'Office');
  assert.equal(reopened.computers()[0].pinned, true);
  assert.equal(reopened.connected(current)[0].id, recent.id);
  assert.equal(reopened.history().length, 1);
  assert.equal(reopened.save({ ...current, deviceId:peer.deviceId }), favorite);
  const other = { deviceId:crypto.randomUUID(), name:'Other device', computerName:peer.computerName };
  reopened.rememberComputer(other,old);
  assert.equal(reopened.decorate(old).deviceId, other.deviceId);
  assert.equal(reopened.recall(old), '');
  assert.equal(reopened.get(favorite).deviceId,peer.deviceId);
  assert.equal(reopened.get(favorite).address,current.address);
  assert.equal(reopened.recall(current), 'last-password');
});
