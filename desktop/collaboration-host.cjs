'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { ChatStore } = require('./chat-store.cjs');
const { Transfers } = require('./transfers.cjs');
const { UUID } = require('./discovery.cjs');
function voiceBytes(value) {
  if(typeof value!=='string'||value.length>14*1024**2||!/^data:audio\/webm(?:;codecs=opus)?;base64,[A-Za-z0-9+/]+=*$/.test(value))throw new Error('Invalid voice message.');
  const bytes=Buffer.from(value.slice(value.indexOf(',')+1),'base64');
  if(bytes.length<4||bytes.length>10*1024**2||bytes.readUInt32BE(0)!==0x1a45dfa3)throw new Error('Invalid voice message.');
  return bytes;
}
function installCollaboration({ systemInfo=async()=>{throw Error('System details unavailable.');},ipcMain, state, app, safeStorage, dialog, shell, smoke, settings, clipboardRead=async()=>({files:[]}), decorateComputer = peer => peer, rememberComputer = () => {}, received = () => {}, messageReceived = () => {},catalogChanged=()=>{},previewImage=async()=>'' }) {
  let previewQueue=Promise.resolve();
  function store(s) {
    if (!s.identity) throw new Error('The device is not initialized.');
    return s.chatStore ||= new ChatStore({ file: path.join(app.getPath('userData'), `chat-${s.identity.deviceId}.dat`), self: s.identity.deviceId,
      encrypt: text => { if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows credential encryption is unavailable.'); return safeStorage.encryptString(text); },
      decrypt: bytes => safeStorage.decryptString(bytes) });
  }
  function grant(s, id) { const value = s.chatGrants?.get(id); if (!value) throw new Error('Chat permission is required.');if(store(s).isBlocked(value.peer.deviceId))throw new Error('Contact is blocked.');return value; }
  async function saveAttachments(s, history, { message, selection, input }) {
    if (message?.conversation !== `p:${s.identity.deviceId}` || message.sender !== s.identity.deviceId || message.kind !== 'file' || !UUID.test(message.id)) throw new Error('Invalid chat message.');
    const root = path.join(app.getPath('downloads'), 'ShatootConnect Saved Messages');
    const source = new Transfers(root);
    let entries, voice;
    if (selection === 'voice') {
      voice = voiceBytes(input);
      entries = [{ name: `Voice-${randomUUID()}.webm` }];
    } else {
      let paths;
      if (selection === 'sources') paths = input;
      else if (selection === 'clipboard-sources') paths = (await clipboardRead(s)).files;
      else if (selection === 'pick') {
        const picked = await dialog.showOpenDialog(s.chatWindow || s.win, { properties: ['openFile', 'multiSelections'] });
        if (picked.canceled) return;
        paths = picked.filePaths;
      } else throw new Error('Invalid chat file operation.');
      if (Array.isArray(paths) && !paths.length) return;
      if (!Array.isArray(paths) || paths.some(file => typeof file !== 'string' || !path.isAbsolute(file))) throw new Error('Invalid media.');
      entries = await source.offer(paths);
    }

    await fs.promises.mkdir(root, { recursive: true });
    const folder = await fs.promises.mkdtemp(path.join(root, 'Saved-'));
    try {
      const topLevel = new Set();
      for (const entry of entries) {
        const segments = entry.name.split('/'), destination = path.join(folder, ...segments);
        topLevel.add(path.join(folder, segments[0]));
        if (entry.directory) await fs.promises.mkdir(destination, { recursive: true });
        else {
          await fs.promises.mkdir(path.dirname(destination), { recursive: true });
          if (voice) await fs.promises.writeFile(destination, voice, { flag: 'wx' });
          else await fs.promises.copyFile(source.sources.get(entry.id).file, destination, fs.constants.COPYFILE_EXCL);
        }
      }
      const text = message.text || entries.slice(0, 12).map(entry => entry.name).join('\n').slice(0, 7800) + (entries.length > 12 ? `\n+ ${entries.length - 12}` : '');
      const result = history.append({ ...message, text }, true, [...topLevel]);
      if (result.duplicate || result.message.deleted) await fs.promises.rm(folder, { recursive: true, force: true });
      return result.message;
    } catch (error) {
      await fs.promises.rm(folder, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }
  ipcMain.handle('collaboration', async (event, op, value = {}) => {
    const s = state(event), history = store(s);
    if(op==='system-info'){const g=grant(s,value.session);if(g.infoAt&&Date.now()-g.infoAt<1000)throw Error('Please wait before refreshing system details.');g.infoAt=Date.now();return systemInfo(s.identity.deviceId);}
    if(op==='system-info-result'){const g=grant(s,value.session);if(value.data?.deviceId!==g.peer.deviceId)throw Error('The computer identity changed.');return require('../shared/system-info.cjs').normalize(value.data);}
    if(op==='block'){const result=history.block(value.peer,value.blocked);catalogChanged(s);return result;}
    if(op==='collection')return history.collection(value.conversation,value.name);
    if(op==='emoji-usage')return history.emojiUsage(value.emoji);
    if(op==='list'){const list=history.list();catalogChanged(s);return {...list,contacts:list.contacts.map(peer=>decorateComputer(peer,peer.route)),groups:list.groups.map(g=>({...g,members:g.members.map(m=>decorateComputer(m))}))};}
    if(op==='story-seen')return history.storySeen(value.id);
    if(op==='story-event'){const result=history.storyEvent(value.event,value.outgoing===true,value.outgoing?undefined:grant(s,value.session).peer.deviceId);catalogChanged(s);return result;}
    if(op==='pending-story-events')return history.pendingStoryEvents(value.peer);
    if(op==='story-shared')return history.sharedStory(value.id,grant(s,value.session).peer.deviceId);
    if(op==='delivered-story-event')return history.deliveredStoryEvent(value.id,value.peer);
    if(op==='pin-message')return history.pinMessage(value.conversation,value.id);
    const mediaStore=()=>s.storyMedia||=(new(require('./story-media.cjs').StoryMedia)(path.join(app.getPath('userData'),'story-media')));
    if(op==='story-media-pick'){const chosen=await dialog.showOpenDialog(s.win,{properties:['openFile'],filters:[{name:'Video and music (32 MB)',extensions:['mp4','webm','mp3','m4a','ogg','wav']}]});if(chosen.canceled)return;const media=mediaStore();media.prune(history.list().stories);s.storyDraftMedia=media.import(chosen.filePaths[0]);return s.storyDraftMedia;}
    if(op==='story-media-draft-read'){if(!s.storyDraftMedia||value.hash!==s.storyDraftMedia.hash)throw Error('Choose media before editing.');return mediaStore().read(s.storyDraftMedia,value.offset);}
    if(op==='story-media-draft-begin'){s.storyExportMedia=require('./story-media.cjs').metadata(value.media);return true;}
    if(op==='story-media-draft-write'){if(!s.storyExportMedia||value.hash!==s.storyExportMedia.hash)throw Error('Invalid story export.');const complete=mediaStore().write(s.storyExportMedia,value.offset,value.bytes);return complete?s.storyExportMedia:null;}
    if(op==='story-media-url'){const story=history.list().stories.find(v=>v.id===value.id);if(!story?.media||!mediaStore().has(story.media))throw Error('Story media is unavailable.');return `shatoot-media://${story.id}/story`;}
    if(op.startsWith('story-media-')){const story=history.list().stories.find(v=>v.id===value.id);if(!story?.media)throw Error('Story expired or unavailable.');if(op==='story-media-status')return mediaStore().has(story.media);if(op==='story-media-local')return mediaStore().read(story.media,value.offset);const g=grant(s,value.session);if(op==='story-media-read'){if(story.sender!==s.identity.deviceId)throw Error('Only the author shares story media.');return mediaStore().read(story.media,value.offset);}if(op==='story-media-write'){if(story.sender!==g.peer.deviceId)throw Error('Invalid story author.');return mediaStore().write(story.media,value.offset,value.bytes);}throw Error('Invalid story media operation.');}
    if(op==='story'){const result=history.story(value.story,value.outgoing===true,value.outgoing?undefined:grant(s,value.session).peer.deviceId);mediaStore().track(history.load().stories);return result;}
    if(op==='delete-story')return history.deleteStory(value.id,value.session?grant(s,value.session).peer.deviceId:s.identity.deviceId);
    if(op==='message')return history.history({conversation:value.conversation,limit:100}).find(m=>m.id===value.id)||history.load().messages.find(m=>m.id===value.id&&m.conversation===value.conversation);
    if(op==='forward-sources'){const row=history.load().messages.find(m=>m.id===value.id&&m.conversation===value.conversation&&!m.deleted);if(!row||row.kind!=='file')throw Error('This message is unavailable.');const token=Object.entries(history.load().attachments).find(([,attachment])=>attachment.message===row.id&&attachment.conversation===row.conversation)?.[0];if(!token)throw Error('This message is unavailable.');const files=history.files(token);if(!files.length)throw Error('This message is unavailable.');return files;}
    if(op==='history')return history.history(value).map(m=>({...m,displayName:decorateComputer({deviceId:m.sender,name:m.name}).displayName||m.name}));
    if(op==='history-page'){const page=history.historyPage(value);return {...page,messages:page.messages.map(m=>({...m,displayName:decorateComputer({deviceId:m.sender,name:m.name}).displayName||m.name}))};}
    if(op==='latest-own-message')return history.load().messages.findLast(m=>m.conversation===value.conversation&&m.sender===s.identity.deviceId&&!m.deleted&&['text','file'].includes(m.kind));
    if(op==='conversation-state')return history.conversationState(value.conversation,value);
    if(op==='reorder-pins')return history.reorderPins(value.order);
    if (op === 'file-policy') return history.filePolicy(value.conversation,value.mode);
    if (op === 'pending') return history.pending(value.peer);
    if(op==='schedule')return history.schedule(value);
    if(op==='scheduled')return history.scheduled(value.conversation);
    if(op==='cancel-scheduled')return history.cancelScheduled(value.id);
    if(op==='dispatch-due')return history.dispatchDue(value.name);
    if(op==='pending-reactions')return history.pendingReactions(value.peer);
    if(op==='delivered-reaction')return history.deliveredReaction(value.id,value.peer);
    if(op==='react'){
      const reaction=value.reaction;
      if(!value.outgoing){const g=grant(s,value.session),group=history.load().groups[reaction?.conversation?.slice(2)];if(reaction?.conversation===`p:${g.peer.deviceId}`){if(reaction.sender!==g.peer.deviceId)throw new Error('Invalid reaction author.');}else if(!group||(group.owner!==g.peer.deviceId&&(group.owner!==s.identity.deviceId||reaction.sender!==g.peer.deviceId)))throw new Error('Invalid reaction author.');}
      const result=history.react(reaction,value.outgoing===true);catalogChanged(s);return result;
    }
    if(op==='pending-receipts')return history.pendingReceipts(grant(s,value.session).peer.deviceId);
    if(op==='ack-receipt')return history.ackReceipt(value.id,grant(s,value.session).peer.deviceId);
    if(op==='receipt')return history.receipt(value.receipt,grant(s,value.session).peer.deviceId);
    if(op==='failed')return history.failed(value.id,value.peer);
    if(op==='peer-preview'){const g=grant(s,value.session);if(value.previewKind!=='wallpaper')return false;if(typeof value.preview!=='string'||value.preview.length>90000||!/^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(value.preview))throw new Error('Invalid desktop preview.');rememberComputer({deviceId:g.peer.deviceId,preview:value.preview,previewKind:'wallpaper'},undefined,true);return true;}
    if (op === 'contact') {
      const route = value.route;
      if (route && (typeof route !== 'object' || !['lan', 'id'].includes(route.type) || typeof route.address !== 'string' || route.address.length > 300 || (route.endpoint && (typeof route.endpoint !== 'string' || route.endpoint.length > 500)))) throw new Error('Invalid contact address.');
      rememberComputer(value.peer,route);return history.contact(value.peer, route);
    }
    if(op==='group') {if(value.owner!==s.identity.deviceId){const g=grant(s,value.session);if(g.peer.deviceId!==value.owner)throw new Error('Only the group owner can edit the group.');}return history.group(value);}
    if(op==='pending-changes')return history.pendingChanges(value.peer);
    if(op==='delivered-change')return history.deliveredChange(value.id,value.peer);
    if(op==='mutate') {
      const change=value.mutation;
      if(!value.outgoing){const g=grant(s,value.session),group=history.load().groups[change?.conversation?.slice(2)];if(change?.conversation===`p:${g.peer.deviceId}`){if(change.sender!==g.peer.deviceId)throw new Error('Invalid message author.');}else if(!group||(group.owner!==g.peer.deviceId&&(group.owner!==s.identity.deviceId||change.sender!==g.peer.deviceId)))throw new Error('Invalid message author.');}
      return history.mutate(change,value.outgoing===true);
    }
    if (op === 'approve-group') {
      const g = grant(s, value.session), group = value.group;
      if (!UUID.test(group?.id) || group.owner !== g.peer.deviceId || typeof group.name !== 'string' || group.name.length > 60 || !Array.isArray(group.members) || group.members.some(m => !UUID.test(m.deviceId) || typeof m.name !== 'string' || m.name.length > 60)) throw new Error('Invalid group invitation.');
      if (s.chatPrompt) return false; s.chatPrompt = true;
      try { const fa = s.language === 'fa'; const result = smoke ? { response: 1 } : await dialog.showMessageBox(s.chatWindow || s.win, { type: 'question', title: 'Shatoot Connect', buttons: fa ? ['رد', 'پیوستن به گروه'] : ['Decline', 'Join group'], defaultId: 0, cancelId: 0,
        message: fa ? `پیوستن به گروه ${group.name}؟` : `Join ${group.name}?`, detail: `${decorateComputer(g.peer).displayName||g.peer.name}\n${group.members.slice(0,10).map(m => m.name).join(', ')}` }); return result.response === 1; }
      finally { s.chatPrompt = false; }
    }
    if (op === 'append') { const result=history.append(value.message,value.outgoing===true);if(!value.outgoing&&!result.duplicate&&!result.message.deleted&&result.message.kind==='text')messageReceived(s,result.message);return result; }
    if (op === 'save-attachments') return saveAttachments(s, history, value);
    if (op === 'delivered') { if (!UUID.test(value.id) || !UUID.test(value.peer)) throw new Error('Invalid receipt.'); return history.delivered(value.id, value.peer); }
    if(op==='voice-data') {
      const files=history.files(value.token);
      if(files.length!==1||!/^Voice-[a-f0-9-]{36}\.webm$/i.test(path.basename(files[0])))throw new Error('This voice message is unavailable.');
      const stat=await fs.promises.lstat(files[0]);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>10*1024**2)throw new Error('Invalid voice message.');
      const bytes=await fs.promises.readFile(files[0]);if(bytes.length<4||bytes.length>10*1024**2||bytes.readUInt32BE(0)!==0x1a45dfa3)throw new Error('Invalid voice message.');
      return bytes.toString('base64');
    }
    if(op==='inline-media-info'){const files=history.files(value.token);if(!Number.isInteger(value.index)||value.index<0||value.index>=files.length)throw Error('Invalid media.');const file=files[value.index],mime=require('./attachment-protocol.cjs').mime(file);if(!mime)throw Error('Unsupported media.');return {name:path.basename(file),mime};}
    if(op==='composer-stage'){
      let paths;
      if(value.operation==='pick'){const picked=await dialog.showOpenDialog(s.chatWindow||s.win,{properties:['openFile','multiSelections']});paths=picked.canceled?[]:picked.filePaths;}
      else if(value.operation==='sources')paths=value.value;
      else if(value.operation==='clipboard')paths=(await clipboardRead(s)).files;
      else if(value.operation==='image'){
        const data=value.value;if(typeof data!=='string'||data.length>14*1024**2||!/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*$/.test(data))throw Error('Invalid clipboard image.');
        const image=require('electron').nativeImage.createFromDataURL(data);if(image.isEmpty())throw Error('Invalid clipboard image.');const bytes=image.toPNG();if(bytes.length>10*1024**2)throw Error('Clipboard image is too large.');
        const directory=path.join(app.getPath('userData'),'sent-images');await fs.promises.mkdir(directory,{recursive:true});const file=path.join(directory,`Image-${require('node:crypto').randomUUID()}.png`);await fs.promises.writeFile(file,bytes,{flag:'wx'});paths=[file];
      }else throw Error('Invalid clipboard operation.');
      if(!Array.isArray(paths)||paths.length>24||paths.some(file=>typeof file!=='string'||!path.isAbsolute(file)))throw Error('Choose up to 24 media files.');
      const metadata=await Promise.all(paths.map(async file=>{const stat=await fs.promises.lstat(file);if(stat.isSymbolicLink()||(!stat.isFile()&&!stat.isDirectory()))throw Error('Invalid media.');return {path:file,name:path.basename(file),size:stat.size,directory:stat.isDirectory(),mime:require('./attachment-protocol.cjs').mime(file)};}));
      s.composerMedia||=new Map();if(s.composerMedia.size>=24)s.composerMedia.delete(s.composerMedia.keys().next().value);const token=require('node:crypto').randomUUID();s.composerMedia.set(token,paths);
      return metadata.map((file,index)=>({...file,url:`shatoot-media://${token}/${index}`}));
    }
    if(op==='composer-pick'){const picked=await dialog.showOpenDialog(s.chatWindow||s.win,{properties:['openFile','multiSelections'],filters:[{name:'Media',extensions:['png','jpg','jpeg','gif','webp','avif','mp4','webm','mp3','m4a','ogg','wav']}]});if(picked.canceled)return [];if(picked.filePaths.length>24)throw Error('Choose up to 24 media files.');s.composerMedia||=new Map();if(s.composerMedia.size>=24)s.composerMedia.delete(s.composerMedia.keys().next().value);const token=require('node:crypto').randomUUID();s.composerMedia.set(token,picked.filePaths);return picked.filePaths.map((file,index)=>{const mime=require('./attachment-protocol.cjs').mime(file);if(!mime)throw Error('Unsupported media.');return {path:file,name:path.basename(file),mime,url:`shatoot-media://${token}/${index}`};});}
    if(op==='attachment-preview'){
      const files=history.files(value.token),result=[];s.attachmentPreviews||=new Map();
      for(let index=0;index<Math.min(8,files.length);index++){const file=files[index];let stat;try{stat=await fs.promises.lstat(file);}catch{continue;}if(stat.isSymbolicLink()||(!stat.isFile()&&!stat.isDirectory()))continue;const extension=path.extname(file).slice(1).toUpperCase();let image='';
        if(stat.isFile()&&stat.size<=10*1024**2&&/^(PNG|JPG|JPEG|GIF|WEBP|AVIF)$/.test(extension)){const key=file+'|'+stat.size+'|'+stat.mtimeMs;let cached=s.attachmentPreviews.get(key);if(!cached){cached=previewQueue.then(()=>previewImage(file)).catch(()=> '');previewQueue=cached.then(()=>{});s.attachmentPreviews.set(key,cached);while(s.attachmentPreviews.size>80)s.attachmentPreviews.delete(s.attachmentPreviews.keys().next().value);}image=await cached;}
        result.push({index,name:path.basename(file),extension,size:stat.size,directory:stat.isDirectory(),image});
      }return result;
    }
    if(op==='reveal-attachment'){const files=history.files(value.token);if(value.index!==undefined&&(!Number.isInteger(value.index)||value.index<0||value.index>=files.length))throw new Error('This attachment is unavailable.');const file=files[value.index??0];if(!fs.existsSync(file))throw new Error('The file was moved or deleted.');shell.showItemInFolder(file);return;}
    if (op === 'open-attachment') { const files = history.files(value.token); if(value.index!==undefined&&(!Number.isInteger(value.index)||value.index<0||value.index>=files.length))throw new Error('This attachment is unavailable.');if(!fs.existsSync(files[value.index??0]))throw new Error('The file was moved or deleted.');const error=await shell.openPath(value.index!==undefined?files[value.index]:files.length===1?files[0]:path.dirname(files[0]));if(error)throw new Error(error);return; }
    if (op === 'approve' || op === 'grant') {
      if (!UUID.test(value.session) || !UUID.test(value.peer?.deviceId) || typeof value.peer.name !== 'string' || value.peer.name.length > 60) throw new Error('Invalid chat request.');
      if(history.isBlocked(value.peer.deviceId)){if(op==='approve')return false;throw new Error('Contact is blocked.');}
      if (op === 'approve' && settings().requireChatApproval === true) {
        if (s.chatPrompt) return false;
        s.chatPrompt = true;
        try {
          const fa = s.language === 'fa';
          const result = smoke ? { response: 1 } : await dialog.showMessageBox(s.chatWindow || s.win, { type: 'question', title: 'Shatoot Connect', buttons: fa ? ['رد', 'پذیرش چت'] : ['Decline', 'Accept chat'], defaultId: 0, cancelId: 0,
            message: fa ? `${decorateComputer(value.peer).displayName||value.peer.name} درخواست گفت‌وگو دارد.` : `${decorateComputer(value.peer).displayName||value.peer.name} wants to chat.`,
            detail: fa ? 'این اجازه فقط برای چت است. دریافت فایل از تنظیمات سراسری یا همین چت پیروی می‌کند؛ دسترسی به صفحه، موس یا کیبورد داده نمی‌شود.' : 'Chat permission only. File reception follows global or per-chat settings. This does not share your screen, mouse or keyboard.' });
          if (result.response !== 1) return false;
        } finally { s.chatPrompt = false; }
      }
      s.chatGrants ||= new Map();
      if (s.chatGrants.size >= 16 && !s.chatGrants.has(value.session)) throw new Error('Chat connection limit reached.');
      if (!s.chatGrants.has(value.session)) s.chatGrants.set(value.session, { peer: value.peer, send: new Transfers(app.getPath('downloads')), receive: new Transfers(app.getPath('downloads')) });
      return true;
    }
    if (op === 'end') {
      const g = s.chatGrants?.get(value.session); s.chatGrants?.delete(value.session);
      if(g?.promptOwner)dialog.cancelFor?.(g.promptOwner,`file:${value.session}`);
      if (g) await Promise.allSettled([g.send.reset(), g.receive.reset()]); return;
    }
    throw new Error('Invalid chat operation.');
  });
  ipcMain.handle('collaboration-files', async (event, session, op, value) => {
    const s = state(event), g = grant(s, session), history = store(s);
    if (op === 'pick') { const picked = await dialog.showOpenDialog(s.chatWindow || s.win, { properties: ['openFile', 'multiSelections'] }); return picked.canceled ? [] : g.send.offer(picked.filePaths); }
    if (op === 'sources') return g.send.offer(value);
    if(op==='clipboard-sources'){const data=await clipboardRead(s);return data.files.length?g.send.offer(data.files):[];}
    if (op === 'received-sources') return g.send.offer(history.files(value));
    if(op==='voice') {
      const bytes=voiceBytes(value);
      const directory=path.join(app.getPath('userData'),'sent-voice');await fs.promises.mkdir(directory,{recursive:true});
      const file=path.join(directory,`Voice-${require('node:crypto').randomUUID()}.webm`);await fs.promises.writeFile(file,bytes,{flag:'wx'});
      try{return await g.send.offer([file]);}catch(error){await fs.promises.unlink(file).catch(()=>{});throw error;}
    }
    if(op==='clipboard-image') {
      if(typeof value!=='string'||value.length>14*1024**2||!/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*$/.test(value))throw new Error('Invalid clipboard image.');
      const image=require('electron').nativeImage.createFromDataURL(value);if(image.isEmpty())throw new Error('Invalid clipboard image.');
      const png=image.toPNG();if(png.length>10*1024**2)throw new Error('Clipboard image is too large.');
      const directory=path.join(app.getPath('userData'),'sent-images');await fs.promises.mkdir(directory,{recursive:true});
      const file=path.join(directory,`Image-${require('node:crypto').randomUUID()}.png`);await fs.promises.writeFile(file,png,{flag:'wx'});
      try{return await g.send.offer([file]);}catch(error){await fs.promises.unlink(file).catch(()=>{});throw error;}
    }
    if(op==='attach-sources') {
      const message=history.load().messages.find(m=>m.id===value.id&&m.conversation===value.conversation&&m.sender===s.identity.deviceId&&m.kind==='file');
      if(!message)throw new Error('Invalid outgoing attachment.');
      return history.attachment(message.conversation,message.id,g.send.selectedPaths||[]);
    }
    if (op === 'read') return g.send.read(value);
    if (op === 'begin') {
      if(history.isBlocked(value?.message?.sender))throw new Error('Contact is blocked.');
      if (!Array.isArray(value?.entries) || value.entries.length > 1000 || !value.message || value.message.kind !== 'file' || !UUID.test(value.message.id)) throw new Error('Invalid file offer.');
      if (g.receive.incoming || g.prompt) throw new Error('Another incoming file offer is awaiting approval.');
      const conversation = value.message.conversation;
      if (conversation === `p:${g.peer.deviceId}`) { if (value.message.sender !== g.peer.deviceId) throw new Error('Invalid file sender.'); }
      else {
        const group = history.load().groups[String(conversation).slice(2)];
        if (!conversation?.startsWith('g:') || !group || !group.members.some(m => m.deviceId === value.message.sender) || (group.owner !== g.peer.deviceId && (group.owner !== s.identity.deviceId || value.message.sender !== g.peer.deviceId))) throw new Error('Invalid group file offer.');
      }
      g.prompt = true;g.promptOwner=s.chatWindow||s.win;
      try {
        const count = value.entries.length, bytes = value.entries.reduce((total, file) => total + (Number.isSafeInteger(file.size) && file.size >= 0 ? file.size : 0), 0);
        if (bytes > 10 * 1024 ** 3) throw new Error('Transfer limit: 10 GB.');
        const fa = s.language === 'fa';
        const policy=history.filePolicy(conversation),accept=policy==='accept'||(policy==='inherit'&&settings().autoAcceptFiles!==false);
        const result = smoke || accept ? { response: 1 } : await dialog.showMessageBox(g.promptOwner, { type: 'question', priority:`file:${session}`, title: 'Shatoot Connect', buttons: fa ? ['رد', 'دریافت فایل‌ها'] : ['Decline', 'Receive files'], defaultId: 0, cancelId: 0,
          message: fa ? `دریافت ${count} فایل از ${decorateComputer(g.peer).displayName||g.peer.name}؟` : `Receive ${count} files from ${decorateComputer(g.peer).displayName||g.peer.name}?`,
          detail: `${Math.ceil(bytes / 1024)} KB\n${value.entries.slice(0, 6).map(e => typeof e.name === 'string' ? e.name.slice(0, 150) : '').join('\n')}\nDownloads` });
        if (result.response !== 1) throw new Error('File offer declined.');
        if(grant(s,session)!==g)throw new Error('Chat permission is required.');
        await g.receive.begin(value.entries);
        if(s.chatGrants?.get(session)!==g){await g.receive.abort();throw new Error('Chat permission is required.');}
        g.message = value.message; return true;
      } finally { g.prompt = false;g.promptOwner=null; }
    }
    if (op === 'write') return g.receive.write(value);
    if (op === 'end-file') return g.receive.endFile(value);
    if (op === 'finish') {
      const files = await g.receive.finish(), message = g.message; g.message = null;
      const record = history.append(message).message;
      const attachment = record.deleted?undefined:history.attachment(record.conversation, record.id, files);
      if(!record.deleted)received(s,record,files);
      return { count: files.length, attachment };
    }
    if (op === 'cancel') { g.message = null; await g.receive.abort(); return; }
    throw new Error('Invalid chat file operation.');
  });
  return { close: s => { for (const g of s.chatGrants?.values() || []) { g.send.reset().catch(() => {}); g.receive.reset().catch(() => {}); } s.chatGrants?.clear(); } };
}
module.exports = { installCollaboration };
