'use strict';
(() => {
  const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  class CollaborationClient {
    constructor({ api, self, internet, ensureInternet, changed = () => {}, error = () => {}, progress = () => {} }) {
      Object.assign(this, { api, self, internet, ensureInternet, changed, error, progress }); this.storyFetches=new Map();this.prefetchedStories=new Set();this.storyPrefetchQueue=Promise.resolve();this.sessions = new Map(); this.connectAttempts=new Set(); this.fileQueue = Promise.resolve(); this.catalog = { contacts: [], groups: [], conversations: [] }; this.ready = this.refresh();
      api.onChatReceipts?.(()=>this.sendReceipts());
    }
    async ensurePeer(id,background=false) {
      if(this.catalog.blocked?.[id])throw new Error('Contact is blocked.');const current=this.peer(id);if(current)return current;
      const nearby=this.nearby?.find(p=>p.deviceId===id),saved=this.catalog.contacts.find(p=>p.deviceId===id);
      const route=nearby?.endpoints?.length?{type:'lan',address:nearby.endpoints[0]}:saved?.route;
      if(!route)throw new Error('This contact is offline.');
      return this.connect({...route,deviceId:id,name:saved?.name||nearby?.name,background});
    }
    async reconnectKnown(){
      if(this.reconnecting)return;this.reconnecting=true;this.retries||=new Map();
      try{await this.ready;for(const peer of this.catalog.contacts){
        if(this.catalog.blocked?.[peer.deviceId]||this.peer(peer.deviceId)||this.sessions.size>=14||this.connectAttempts.size>=2)continue;
        const nearby=this.nearby?.some(p=>p.deviceId===peer.deviceId);
        if((!nearby&&!peer.route)||(nearby&&this.self.deviceId>peer.deviceId)||Date.now()<(this.retries.get(peer.deviceId)||0))continue;
        if(!nearby&&peer.route?.type==='id'&&!this.internet().registered)continue;
        this.retries.set(peer.deviceId,Date.now()+5000);
        this.ensurePeer(peer.deviceId,true).catch(()=>{});
      }
      const context=this.internet();if(context.registered)for(const card of await this.api.connections?.('computers')||[]){
        if(!card.endpoint||card.endpoint!==context.endpoint||this.sessions.size>=14||this.connectAttempts.size>=2||this.catalog.contacts.some(c=>c.deviceId===card.deviceId&&card.deviceId))continue;
        const key=`card:${card.endpoint}:${card.address}`;if(Date.now()<(this.retries.get(key)||0)||[...this.sessions.values()].some(s=>s.route.address===card.address&&s.route.endpoint===card.endpoint))continue;
        this.retries.set(key,Date.now()+30000);this.connect({type:'id',address:card.address,endpoint:card.endpoint,deviceId:card.deviceId,name:card.name,background:true}).catch(()=>{});
      }}finally{this.reconnecting=false;}
    }
    refresh() {
      if(this.refreshFlight){
        if(!this.refreshQueued)this.refreshQueued=this.refreshFlight.catch(()=>{}).then(()=>{this.refreshQueued=null;return this.refresh();});
        return this.refreshQueued;
      }
      this.refreshFlight=(async()=>{this.catalog=await this.api.collaboration('list');this.notify();this.sendReceipts();this.sendStoryEvents();this.prefetchStories();})().finally(()=>{this.refreshFlight=null;});
      return this.refreshFlight;
    }
    sendStoryEvents(){for(const s of this.sessions.values())if(!s.closed&&s.channel?.readyState==='open'&&s.features?.includes('story-events-v1'))this.flushStoryEvents(s).catch(()=>{});}
    async flushStoryEvents(s){
      if(s.storyEventsBusy){s.storyEventsAgain=true;return;}s.storyEventsBusy=true;
      try{do{s.storyEventsAgain=false;let events;do{events=await this.api.collaboration('pending-story-events',{peer:s.peer.deviceId});const ready=events.filter(e=>this.catalog.stories.find(story=>story.id===e.story)?.sender!==this.self.deviceId||s.sentStories?.has(e.story));for(const event of ready){await this.rpc(s,'story-event',{...event,pending:undefined});await this.api.collaboration('delivered-story-event',{id:event.id,peer:s.peer.deviceId});}if(ready.length!==events.length)break;}while(events.length===100&&!s.closed);}while(s.storyEventsAgain&&!s.closed);}finally{s.storyEventsBusy=false;}
    }
    sendReceipts(){for(const s of this.sessions.values())if(!s.closed&&s.channel?.readyState==='open'&&s.features?.includes('message-receipts-v1'))this.flushReceipts(s).catch(()=>{});}
    async flushReceipts(s){
      if(s.receiptsBusy){s.receiptsAgain=true;return;}s.receiptsBusy=true;
      try{do{s.receiptsAgain=false;let receipts;do{receipts=await this.api.collaboration('pending-receipts',{session:s.id});for(const receipt of receipts){await this.rpc(s,'message-receipt',receipt);await this.api.collaboration('ack-receipt',{session:s.id,id:receipt.id});}}while(receipts.length===100&&!s.closed);}while(s.receiptsAgain&&!s.closed);}finally{s.receiptsBusy=false;}
    }
    refreshSoon(){if(this.refreshTimer)return;this.refreshTimer=setTimeout(()=>{this.refreshTimer=null;this.refresh().catch(e=>this.error(e.message));},32);}
    notify(change) { this.changed(change); }
    peer(id) { return [...this.sessions.values()].find(s => !s.closed && s.peer?.deviceId === id && s.channel?.readyState === 'open'); }
    group(id) { return this.catalog.groups.find(g => g.id === id); }
    connected() { return [...new Map([...this.sessions.values()].filter(s => !s.closed && s.channel?.readyState === 'open').map(s => [s.peer.deviceId, s.peer])).values()]; }
    session(id, route, peer) {
      if (this.sessions.size >= 16) throw new Error('Chat connection limit reached.');
      const s = { id, route, peer, candidates: [], pending: new Map(), sequence: 0, queue: Promise.resolve(), signaling: Promise.resolve(), groups: new Set(), declined: new Set(), frames: new Map() };
      s.promise = new Promise((resolve, reject) => { s.resolve = resolve; s.reject = reject; }); s.promise.catch(() => {});
      s.timer = setTimeout(() => this.close(s, 'Chat invitation timed out.'), 65000); this.sessions.set(id, s); this.notify(); return s;
    }
    async connect(destination){const attempt=new window.ConnectionAttempt();attempt.background=destination.background===true;this.connectAttempts.add(attempt);this.notify();try{return await this.connectDestination(destination,attempt);}finally{this.connectAttempts.delete(attempt);this.notify();}}
    cancelPending(){for(const attempt of this.connectAttempts)attempt.cancel();for(const s of [...this.sessions.values()])if(s.outgoingAttempt&&s.channel?.readyState!=='open')this.close(s,'Connection cancelled.');}
    async connectDestination(destination,attempt) {
      await attempt.wait(this.ready);
      const named = destination.type==='lan' && /[a-z_-]/i.test(destination.address) && await attempt.wait(this.api.connections('lan-name',destination.address));
      if (named) destination={...destination,...named};
      let addressKey=String(destination.address||'').replace(/\s/g,'').toLowerCase();
      const endpoint=destination.endpoint||this.internet().endpoint;
      if(!destination.deviceId){const known=this.catalog.contacts.find(c=>c.route?.type===destination.type&&String(c.route.address||'').replace(/\s/g,'').toLowerCase()===addressKey&&(destination.type!=='id'||c.route.endpoint===endpoint));if(known)destination={...destination,deviceId:known.deviceId,name:known.name};}
      const currentAddress = named?.address || (destination.type==='lan' && this.nearby?.find(peer=>peer.deviceId===destination.deviceId)?.endpoints[0]);
      if(currentAddress){destination={...destination,address:currentAddress};addressKey=currentAddress.toLowerCase();}
      const sameRoute=[...this.sessions.values()].find(s=>!s.closed&&(!destination.deviceId||s.peer?.deviceId===destination.deviceId)&&s.route.type===destination.type&&(destination.type!=='id'||s.route.endpoint===endpoint)&&(String(s.route.address||s.peer?.id||'').replace(/\s/g,'').toLowerCase()===addressKey));
      if(sameRoute)return attempt.wait(sameRoute.promise);
      if (destination.deviceId && this.peer(destination.deviceId)) return this.peer(destination.deviceId);
      const pending = [...this.sessions.values()].find(s => !s.closed && destination.deviceId && s.peer?.deviceId === destination.deviceId);
      if (pending) {
        if (currentAddress && pending.route.type==='lan' && pending.route.address!==currentAddress && pending.outgoingAttempt?.background) this.close(pending,'LAN address changed.');
        else return attempt.wait(pending.promise);
      }
      const id = crypto.randomUUID(); let route;
      if (destination.type === 'lan') {
        const endpoint = await attempt.wait(this.api.directEndpoint(destination.address)), ws = new window.LANSocket(endpoint);
        route = { type: 'lan', address: destination.address, send: data => ws.send(JSON.stringify(data)), socket: ws };
        const s = this.session(id, route, destination.deviceId ? { deviceId: destination.deviceId, name: destination.name || 'Computer' } : null); s.outgoingAttempt=attempt;
        ws.onerror = () => this.close(s, 'LAN connection failed. Check the address, firewall and VPN LAN access.');
        ws.onclose = () => this.close(s, 'Chat connection closed.');
        ws.onmessage = event => {
          if(s.closed||attempt.cancelled)return;let message; try { message = JSON.parse(event.data); } catch { return; }
          if (message.type === 'ready') {
            if (!message.features?.includes('collaboration-v1') || !message.direct) { this.close(s, 'Update Shatoot Connect on the other computer.'); return; }
            if (destination.deviceId && message.deviceId && message.deviceId!==destination.deviceId) { this.close(s,'The IP address now belongs to a different computer.'); return; }
            route.send({ type: 'collab-request', session: id, target: 'direct', deviceId:this.self.deviceId,name:this.self.name,computerName:this.self.computerName,avatar:this.self.avatar,status:this.self.status });
          } else if (message.type?.startsWith('collab-')) this.receive(message, route);
        };
        return attempt.wait(s.promise);
      }
      await attempt.wait(this.ensureInternet());
      for (let n = 0; !this.internet().registered && n < 100; n++) await attempt.wait(pause(100));
      const context = this.internet();
      if (!context.registered || !context.supported) throw new Error('Update and connect to the Internet server to chat by ID.');
      if (destination.endpoint && destination.endpoint !== context.endpoint) throw new Error('Connect to this contact’s saved server in Settings first.');
      const address = String(destination.address).replace(/\s/g, ''); if (!/^\d{9}$/.test(address)) throw new Error('Enter a 9-digit ID or a LAN IP.');
      route = { type: 'id', address, endpoint: context.endpoint, send: context.send };
      const s = this.session(id, route, destination.deviceId ? { deviceId: destination.deviceId, name: destination.name || 'Computer' } : null); s.outgoingAttempt=attempt;
      route.send({ type: 'collab-request', session: id, target: address, ...this.self }); return s.promise;
    }
    receive(message, route) {
      if (!message || !UUID.test(message.session)) return;
      if (message.type === 'collab-invite') {
        if(this.catalog.blocked?.[message.peer?.deviceId]){route.send({type:'collab-reject',session:message.session});return;}
        if (this.sessions.has(message.session) || !UUID.test(message.peer?.deviceId) || message.peer.deviceId === this.self.deviceId) return;
        if (this.peer(message.peer.deviceId) || this.sessions.size >= 16) { route.send({ type: 'collab-reject', session: message.session }); return; }
        const outgoing=[...this.sessions.values()].find(s=>s.outgoingAttempt&&s.peer?.deviceId===message.peer.deviceId&&!s.closed);
        if(outgoing){if(this.self.deviceId<message.peer.deviceId){route.send({type:'collab-reject',session:message.session});return;}this.close(outgoing,'Chat connection replaced.');}
        const s = this.session(message.session, route, message.peer);
        this.api.collaboration('approve', { session: s.id, peer: s.peer }).then(accepted => {
          if (s.closed) { this.api.collaboration('end', { session: s.id }).catch(() => {}); return; }
          route.send({ type: accepted ? 'collab-accept' : 'collab-reject', session: s.id });
          if (!accepted) this.close(s, 'Chat invitation declined.');
        }).catch(error => this.close(s, error.message)); return;
      }
      const s = this.sessions.get(message.session); if (!s || s.closed) return;
      if (message.type === 'collab-ended') { this.close(s, message.reason || 'Chat connection closed.', false); return; }
      s.signaling = s.signaling.then(async () => {
        if (s.closed) return;
        if (message.type === 'collab-accepted') {
          if (!UUID.test(message.peer?.deviceId) || (s.peer && s.peer.deviceId !== message.peer.deviceId)) throw new Error('The chat device identity changed.');
          s.peer = message.peer;
          await this.api.collaboration('grant', { session: s.id, peer: s.peer });
          await Promise.all([
            this.makePeer(s, message),
            this.api.collaboration('contact', { peer: s.peer, route: s.route.type === 'incoming-lan' ? null : { type: s.route.type, address: s.route.address || s.peer.id, endpoint: s.route.endpoint } })
          ]);
          this.refreshSoon();
        } else if (message.type === 'collab-signal' && s.pc) {
          const data = message.data;
          if (data.description) { await s.pc.setRemoteDescription(data.description); for (const candidate of s.candidates.splice(0)) await s.pc.addIceCandidate(candidate); if (data.description.type === 'offer') { await s.pc.setLocalDescription(); s.route.send({ type: 'collab-signal', session: s.id, data: { description: s.pc.localDescription.toJSON() } }); } }
          else if (data.candidate) { if (s.pc.remoteDescription) await s.pc.addIceCandidate(data.candidate); else s.candidates.push(data.candidate); }
        }
      }).catch(error => this.close(s, error.message));
    }
    async makePeer(s, configuration) {
      if (s.pc) throw new Error('Duplicate chat acceptance.');
      const pc = s.pc = new RTCPeerConnection({ iceServers: s.route.type === 'id' ? configuration.iceServers || [] : [], iceTransportPolicy: s.route.type === 'id' && configuration.forceRelay ? 'relay' : 'all' });
      pc.onicecandidate = event => { if (event.candidate && !s.closed) { try { s.route.send({ type: 'collab-signal', session: s.id, data: { candidate: event.candidate.toJSON() } }); } catch (error) { this.error(error.message); } } };
      pc.onconnectionstatechange = () => { if (['failed', 'closed'].includes(pc.connectionState)) this.close(s, 'Chat connection failed. Restricted networks may require TURN.'); this.notify(); };
      pc.ondatachannel = event => { if (event.channel.label === 'collaboration-v1' && !s.channel) this.bind(s, event.channel); else event.channel.close(); };
      if (configuration.offerer) { this.bind(s, pc.createDataChannel('collaboration-v1', { ordered: true, priority: 'low' })); await pc.setLocalDescription(); s.route.send({ type: 'collab-signal', session: s.id, data: { description: pc.localDescription.toJSON() } }); }
    }
    bind(s, channel) {
      s.channel = channel; channel.bufferedAmountLowThreshold = 131072;
      channel.onopen = () => { clearTimeout(s.timer); s.resolve(s); this.notify(); (s.profileReady=this.rpc(s,'profile',this.self)).then(result=>{s.features=result?.features||[];this.sendPreview(s).catch(()=>{});return this.flush(s)}).catch(e=>this.error(e.message));this.flush(s).catch(e=>this.error(e.message));s.previewTimer=setInterval(()=>this.sendPreview(s).catch(()=>{}),60000); };
      channel.onclose = () => this.close(s, 'Chat connection closed.');
      channel.onmessage = event => {
        if (typeof event.data !== 'string' || event.data.length > 64000) return this.close(s, 'Invalid chat packet.');
        let packet; try { packet = JSON.parse(event.data); } catch { return; }
        if (packet.frame != null) {
          if (!Number.isSafeInteger(packet.frame) || !Number.isInteger(packet.index) || !Number.isInteger(packet.total) || packet.total < 1 || packet.total > 512 || typeof packet.chunk !== 'string' || packet.chunk.length > 8192) return this.close(s, 'Invalid chat frame.');
          let frame = s.frames.get(packet.frame);
          if (!frame) { if (packet.index !== 0 || s.frames.size >= 4) return this.close(s, 'Invalid chat frame.'); frame = { next: 0, total: packet.total, bytes: '', timer: setTimeout(() => this.close(s, 'Chat frame timed out.'), 15000) }; s.frames.set(packet.frame, frame); }
          if (frame.next !== packet.index || frame.total !== packet.total) return this.close(s, 'Invalid chat frame.');
          frame.next++; frame.bytes += packet.chunk; if (frame.bytes.length > 3100000) return this.close(s, 'Chat packet is too large.');
          if (frame.next !== frame.total) return; clearTimeout(frame.timer); s.frames.delete(packet.frame);
          try { packet = JSON.parse(frame.bytes); } catch { return this.close(s, 'Invalid chat packet.'); }
        }
        if (packet.reply != null) { const pending = s.pending.get(packet.reply); if (pending) { clearTimeout(pending.timer); s.pending.delete(packet.reply); packet.error ? pending.reject(new Error(packet.error)) : pending.resolve(packet.value); } return; }
        if (!Number.isSafeInteger(packet.id) || typeof packet.op !== 'string') return;
        const lane=['message','message-reaction','receipt','message-change'].includes(packet.op)?'interactiveQueue':'queue';
        s[lane] = (s[lane]||Promise.resolve()).then(async () => {
          if (s.closed) return;
          try { const value = await this.request(s, packet.op, packet.value); if (!s.closed) this.raw(s, { reply: packet.id, value }); }
          catch (error) { if (!s.closed) this.raw(s, { reply: packet.id, error: String(error.message).slice(0, 300) }); }
        }).catch(error => this.close(s, error.message));
      };
    }
    raw(s, packet) {
      if (s.closed || s.channel?.readyState !== 'open') throw new Error('Chat connection closed.');
      const text = JSON.stringify(packet); if (text.length > 3100000) throw new Error('Chat packet is too large.');
      if (text.length <= 56000) { s.channel.send(text); return; }
      const frame = ++s.sequence, total = Math.ceil(text.length / 8192);
      for (let index = 0; index < total; index++) s.channel.send(JSON.stringify({ frame, index, total, chunk: text.slice(index * 8192, (index + 1) * 8192) }));
    }
    rpc(s, op, value) {
      if (s.closed || s.channel?.readyState !== 'open') return Promise.reject(new Error('Chat connection closed.'));
      if (s.pending.size >= 32) return Promise.reject(new Error('Chat request limit reached.'));
      const id = ++s.sequence;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { s.pending.delete(id); reject(new Error('Chat operation timed out.')); }, op === 'begin' ? 120000 : 30000);
        s.pending.set(id, { resolve, reject, timer }); try { this.raw(s, { id, op, value }); } catch (error) { clearTimeout(timer); s.pending.delete(id); reject(error); }
      });
    }
    normalize(s, message) {
      if (!message || !UUID.test(message.sender) || !UUID.test(message.id) || typeof message.conversation !== 'string') throw new Error('Invalid chat message.');
      const result = { id: message.id, conversation: message.conversation, sender: message.sender, name: '', ageMs:message.ageMs,causalAfter:message.causalAfter,replyTo:message.replyTo,forwardedFrom:message.forwardedFrom,kind: message.kind, text: message.deleted?'Message deleted':message.text, at: message.at };
      if (message.conversation === `p:${this.self.deviceId}` && message.sender === s.peer.deviceId) { result.conversation = `p:${s.peer.deviceId}`; result.name = s.peer.name; return result; }
      const group = this.group(message.conversation.slice(2));
      if (!message.conversation.startsWith('g:') || !group || !group.members.some(m => m.deviceId === message.sender) || (group.owner !== s.peer.deviceId && (group.owner !== this.self.deviceId || message.sender !== s.peer.deviceId))) throw new Error('Invalid group message.');
      result.name = group.members.find(m => m.deviceId === message.sender).name;
      if (group.owner === this.self.deviceId) result.pending = group.members.map(m => m.deviceId).filter(id => id !== this.self.deviceId && id !== message.sender);
      return result;
    }
    async computerInfo(peer){const id=peer.deviceId;let s=id&&this.peer(id);if(!s){const route=peer.route||((peer.endpoints?.length||peer.address)?{type:peer.endpoint?'id':'lan',address:peer.address||peer.endpoints[0],endpoint:peer.endpoint}:null);s=route?await this.connect({...route,deviceId:id,name:peer.name}):await this.ensurePeer(id);}if(s.profileReady){const result=await s.profileReady;s.features=result?.features||[];}if(!s.features?.includes('computer-info-v1'))throw Error('Update Shatoot Connect on this computer to view system details.');const data=await this.rpc(s,'system-info',{});return this.api.collaboration('system-info-result',{session:s.id,data});}
    async request(s, op, value) {
      if(op==='system-info')return this.api.collaboration('system-info',{session:s.id});
      if (op === 'profile') {
        if (value?.deviceId !== s.peer.deviceId) throw new Error('Invalid profile identity.');
        Object.assign(s.peer, { name: String(value.name || s.peer.name).slice(0, 60), computerName:value.computerName||s.peer.computerName, avatar: value.avatar, status: value.status,bio:value.bio,photos:value.photos,appVersion:typeof value.appVersion==='string'&&value.appVersion.length<=32&&/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value.appVersion)?value.appVersion:'' });
        await this.api.collaboration('contact', { peer: s.peer }); await this.refresh(); return {features:['computer-info-v1','message-changes-v1','desktop-card-preview-v1','wallpaper-card-v1','message-receipts-v1','message-reactions-v1','stories-v1','story-media-v1','story-events-v1','story-design-v1','message-age-v1']};
      }
      if(op==='story-media-read')return this.api.collaboration('story-media-read',{...value,session:s.id});
      if(op==='story-delete'){if(value?.sender!==s.peer.deviceId)throw new Error('Invalid story author.');await this.api.collaboration('delete-story',{session:s.id,id:value.id});await this.refresh();return true;}
      if(op==='story'){await this.api.collaboration('story',{session:s.id,story:value});await this.refresh();return true;}
      if(op==='story-event'){await this.api.collaboration('story-event',{session:s.id,event:value});await this.refresh();for(const other of this.sessions.values())if(other!==s&&other.channel?.readyState==='open')this.flush(other).catch(()=>{});return true;}
      if(op==='desktop-card-preview'){if(value?.kind==='wallpaper'){await this.api.collaboration('peer-preview',{session:s.id,preview:value.preview,previewKind:'wallpaper'});await this.refresh();}return true;}
      if(op==='message-receipt'){
        const receipt={...value,conversation:value?.conversation===`p:${this.self.deviceId}`?`p:${s.peer.deviceId}`:value?.conversation};
        await this.api.collaboration('receipt',{session:s.id,receipt});await this.refresh();return true;
      }
      if (op === 'group') {
        if (value?.owner !== s.peer.deviceId) throw new Error('Only the group owner can invite members.');
        if (!this.group(value.id) && !await this.api.collaboration('approve-group', { session: s.id, group: value })) return false;
        await this.api.collaboration('group', {...value,session:s.id}); await this.refresh(); return true;
      }
      if(op==='message-change') {
        const normalized=this.normalize(s,value),change={...value,conversation:normalized.conversation,sender:normalized.sender,pending:normalized.pending||[]};
        await this.api.collaboration('mutate',{session:s.id,mutation:change});await this.refresh();
        for(const id of change.pending){const next=this.peer(id);if(next)this.flush(next).catch(e=>this.error(e.message));}return true;
      }
      if(op==='message-reaction'){
        const normalized=this.normalize(s,{...value,id:value?.message,kind:'text'}),reaction={...value,conversation:normalized.conversation,pending:normalized.pending||[]};
        const result=await this.api.collaboration('react',{session:s.id,reaction});if(result.reaction)this.notify({reaction:result.reaction});for(const id of reaction.pending){const next=this.peer(id);if(next)this.flushReactions(next).catch(()=>{});}return true;
      }
      if (op === 'message') {
        const now = Date.now(); if (!s.textRate || now - s.textRate.at > 10000) s.textRate = { at: now, count: 0 }; if (++s.textRate.count > 100) throw new Error('Too many chat messages.');
        const message = this.normalize(s, value); if (message.kind !== 'text') throw new Error('Invalid text message.');
        await this.api.collaboration('append', { message }); this.refreshSoon();
        for (const id of message.pending || []) { const next = this.peer(id); if (next) this.flush(next).catch(e => this.error(e.message)); }
        return true;
      }
      if (op === 'begin') {
        const message = this.normalize(s, value?.message); if (message.kind !== 'file') throw new Error('Invalid file message.');
        s.incomingFile = message; const result = await this.api.collaborationFiles(s.id, 'begin', { entries: value.entries, message }); this.progress({ conversation: message.conversation, text: 'Receiving files…' }); return result;
      }
      if (['write', 'end-file', 'cancel'].includes(op)) return this.api.collaborationFiles(s.id, op, value);
      if (op === 'finish') {
        const result = await this.api.collaborationFiles(s.id, 'finish'); const message = s.incomingFile; s.incomingFile = null; await this.refresh(); this.progress({ conversation: message?.conversation, text: 'Files received. Open the attachment to find them.' });
        const group = message?.conversation.startsWith('g:') && this.group(message.conversation.slice(2));
        if (group?.owner === this.self.deviceId) this.forwardFile(group, message, result.attachment).catch(error => this.error(error.message));
        return { count: result.count };
      }
      throw new Error('Unknown chat request.');
    }
    pendingFor(conversation) {
      if (conversation === `p:${this.self.deviceId}`) return [];
      const group = conversation.startsWith('g:') && this.group(conversation.slice(2));
      if (!group) return [conversation.slice(2)];
      return group.owner === this.self.deviceId ? group.members.map(member => member.deviceId).filter(id => id !== this.self.deviceId) : [group.owner];
    }
    async send(conversation, text, options={}) {
      await this.ready; if (typeof text !== 'string' || !text.trim() || text.length > 8000) throw new Error('Enter a message of up to 8000 characters.');
      const pending = this.pendingFor(conversation);
      const message = { id: crypto.randomUUID(), conversation, sender: this.self.deviceId, name: this.self.name, kind: 'text', text: text.trim(),replyTo:options.replyTo,forwardedFrom:options.forwardedFrom,at: Date.now(), pending };
      Object.assign(message,(await this.api.collaboration('append', { message, outgoing: true })).message);
      for(const id of pending)this.ensurePeer(id).then(s=>this.flushMessages(s)).catch(async error=>{if(!/offline/i.test(error.message)){await this.api.collaboration('failed',{id:message.id,peer:id});this.refreshSoon();}});
      this.refreshSoon();return message;
    }
    async forwardMessage(source,id,target){
      const row=await this.api.collaboration('message',{conversation:source,id});if(!row||row.deleted)throw Error('This message is unavailable.');
      const forwardedFrom={id:row.id,sender:row.sender,name:row.name,kind:row.kind,text:row.text.slice(0,600)};
      if(row.kind==='text')return this.send(target,row.text,{forwardedFrom});
      const paths=await this.api.collaboration('forward-sources',{conversation:source,id});return this.sendFiles(target,'sources',paths,{forwardedFrom});
    }
    async dispatchDue(){
      if(this.scheduling)return;this.scheduling=true;
      try{await this.ready;const messages=await this.api.collaboration('dispatch-due',{name:this.self.name});if(messages.length){await this.refresh();for(const id of new Set(messages.flatMap(m=>m.pending)))this.ensurePeer(id).then(s=>this.flush(s)).catch(()=>{});}}finally{this.scheduling=false;}
    }
    async schedule(conversation,text,sendAt,id){const item=await this.api.collaboration('schedule',{conversation,text,sendAt,id});await this.refresh();return item;}
    async cancelScheduled(id){await this.api.collaboration('cancel-scheduled',{id});await this.refresh();}
    async react(conversation,message,emoji){
      await this.ready;
      const pending=this.pendingFor(conversation);
      const reaction={id:crypto.randomUUID(),message,conversation,sender:this.self.deviceId,emoji,pending};
      const result=await this.api.collaboration('react',{reaction,outgoing:true});
      if(result.reaction)this.notify({reaction:result.reaction});
      for(const id of pending)this.ensurePeer(id).then(s=>this.flushReactions(s)).catch(()=>{});
      return result.reaction;
    }
    async flushReactions(s){
      if(s.reactionsBusy){s.reactionsAgain=true;return;}
      if(s.closed||!s.features?.includes('message-reactions-v1'))return;
      s.reactionsBusy=true;
      try{do{s.reactionsAgain=false;for(const reaction of await this.api.collaboration('pending-reactions',{peer:s.peer.deviceId})){
        const group=reaction.conversation.startsWith('g:')&&this.group(reaction.conversation.slice(2));if(group&&!await this.announceGroup(s,group))continue;
        await this.rpc(s,'message-reaction',{...reaction,pending:undefined});await this.api.collaboration('delivered-reaction',{id:reaction.id,peer:s.peer.deviceId});
      }}while(s.reactionsAgain&&!s.closed);}finally{s.reactionsBusy=false;}
    }
    prefetchStories(){for(const story of this.catalog.stories||[])if(story.media&&story.sender!==this.self.deviceId&&this.peer(story.sender)&&!this.prefetchedStories.has(story.id)){this.prefetchedStories.add(story.id);this.storyPrefetchQueue=this.storyPrefetchQueue.then(()=>this.storyMediaCache(story.id)).catch(()=>{setTimeout(()=>this.prefetchedStories.delete(story.id),30000);});}}
    async storyMediaCache(id){
      if(this.storyFetches.has(id))return this.storyFetches.get(id);
      const operation=(async()=>{const story=this.catalog.stories.find(v=>v.id===id);if(!story?.media)throw Error('Story expired or unavailable.');
        if(!await this.api.collaboration('story-media-status',{id})){const s=this.peer(story.sender);if(!s)throw Error('The story author is offline.');for(let offset=0;offset<story.media.size;){const offsets=Array.from({length:Math.min(8,Math.ceil((story.media.size-offset)/32768))},(_,i)=>offset+i*32768),chunks=await Promise.all(offsets.map(offset=>this.rpc(s,'story-media-read',{id,offset})));for(let i=0;i<chunks.length;i++){const chunk=chunks[i],expected=Math.min(32768,story.media.size-offset);if(chunk.length!==expected)throw Error('Invalid story media chunk.');await this.api.collaboration('story-media-write',{session:s.id,id,offset,bytes:chunk.bytes});offset+=chunk.length;}}}return true;
      })();this.storyFetches.set(id,operation);try{return await operation;}finally{this.storyFetches.delete(id);}
    }
    async storyMedia(story){await this.storyMediaCache(story.id);const url=await this.api.collaboration('story-media-url',{id:story.id}),response=await fetch(url);if(!response.ok)throw Error('Story media is unavailable.');return response.blob();}
    async sendPreview(s){if(s.closed||!s.features?.includes('desktop-card-preview-v1')||s.previewBusy)return;s.previewBusy=true;try{const preview=await this.api.desktopCardPreview();if(preview&&preview!==s.lastPreview){await this.rpc(s,'desktop-card-preview',s.features.includes('wallpaper-card-v1')?{kind:'wallpaper',preview}:preview);s.lastPreview=preview;}}finally{s.previewBusy=false;}}
    async changeMessage(conversation,id,text,removed=false){
      await this.ready;const rows=await this.api.collaboration('history',{conversation,limit:100,search:''});let row=rows.find(m=>m.id===id);
      if(!row)row=await this.api.collaboration('message',{conversation,id});
      if(!row||row.sender!==this.self.deviceId||row.deleted||(!removed&&!['text','file'].includes(row.kind)))throw new Error('Only the sender can change this message.');
      const pending=this.pendingFor(conversation);
      const mutation={id:crypto.randomUUID(),message:id,conversation,sender:this.self.deviceId,kind:'text',removed,text:removed?'':text,revision:(row.revision||0)+1,at:Date.now(),pending};
      await this.api.collaboration('mutate',{mutation,outgoing:true});await this.refresh();for(const id of pending)this.ensurePeer(id).then(s=>this.flush(s)).catch(()=>{});return mutation;
    }
    async announceGroup(s, group) {
      if (s.groups.has(group.id)&&s.groupVersions?.get(group.id)===(group.revision||0)) return true; if (s.declined.has(group.id)) return false;
      if (group.owner !== this.self.deviceId) return true;
      s.groupInvitations||=new Map();if(s.groupInvitations.has(group.id)){await s.groupInvitations.get(group.id);return this.announceGroup(s,group);}
      const invitation=this.rpc(s,'group',group).then(accepted=>{if(accepted){s.groups.add(group.id);s.groupVersions||=new Map();s.groupVersions.set(group.id,group.revision||0);}else s.declined.add(group.id);return accepted;});s.groupInvitations.set(group.id,invitation);
      try{return await invitation;}finally{s.groupInvitations.delete(group.id);}
    }
    async flushMessages(s){
      if(s.textBusy){s.textAgain=true;return;}if(s.closed)return;s.textBusy=true;
      clearTimeout(s.textRetry);
      try{do{s.textAgain=false;for(const message of await this.api.collaboration('pending',{peer:s.peer.deviceId})){
        if(message.kind!=='text')continue;
        const group=message.conversation.startsWith('g:')&&this.group(message.conversation.slice(2));if(group&&!await this.announceGroup(s,group))continue;
        try{await this.rpc(s,'message',this.wire(message));await this.api.collaboration('delivered',{id:message.id,peer:s.peer.deviceId});s.textRetryDelay=0;}
        catch(error){await this.api.collaboration('failed',{id:message.id,peer:s.peer.deviceId});throw error;}
      }}while(s.textAgain&&!s.closed);}catch(error){
        if(!s.closed){s.textRetryDelay=Math.min(15000,(s.textRetryDelay||500)*2);s.textRetry=setTimeout(()=>this.flushMessages(s).catch(()=>{}),s.textRetryDelay);}
        throw error;
      }finally{s.textBusy=false;this.refreshSoon();}
    }
    async flush(s) {
      if(s.closed)return;const messages=this.flushMessages(s);
      if (s.flushing) { s.flushAgain = true; return messages; } s.flushing = true;
      try {
        await messages;
        for(const group of this.catalog.groups)if(group.owner===this.self.deviceId&&group.members.some(m=>m.deviceId===s.peer.deviceId))await this.announceGroup(s,group);
        do {
        s.flushAgain = false;
        if(s.features?.includes('stories-v1')){s.sentStoryDeletes||=new Set();for(const deletion of this.catalog.storyDeletes||[])if(deletion.sender===this.self.deviceId&&!s.sentStoryDeletes.has(deletion.id)){await this.rpc(s,'story-delete',deletion);s.sentStoryDeletes.add(deletion.id);}s.sentStories||=new Set();for(const story of this.catalog.stories||[])if(story.sender===this.self.deviceId&&!s.sentStories.has(story.id)&&(!story.media||s.features?.includes('story-media-v1'))){await this.rpc(s,'story',this.storyWire(s,story));if(s.features?.includes('story-events-v1'))await this.api.collaboration('story-shared',{id:story.id,session:s.id});s.sentStories.add(story.id);}}
        if(s.features?.includes('story-events-v1'))await this.flushStoryEvents(s);
        const messages = await this.api.collaboration('pending', { peer: s.peer.deviceId });
        for (const message of messages) {
          if(message.kind==='file'){
            s.queuedFiles||=new Set();if(!s.queuedFiles.has(message.id)){s.queuedFiles.add(message.id);const operation=this.fileQueue.then(async()=>{if(s.closed||!(await this.api.collaboration('pending',{peer:s.peer.deviceId})).some(m=>m.id===message.id))return;const group=message.conversation.startsWith('g:')&&this.group(message.conversation.slice(2));if(group&&!await this.announceGroup(s,group))return;const paths=await this.api.collaboration('forward-sources',{conversation:message.conversation,id:message.id}),entries=await this.api.collaborationFiles(s.id,'sources',paths);await this.transfer(s,entries,message);await this.api.collaboration('delivered',{id:message.id,peer:s.peer.deviceId});await this.refresh();});this.fileQueue=operation.catch(()=>{});operation.catch(e=>this.error(e.message)).finally(()=>s.queuedFiles.delete(message.id));}continue;
          }
        }
        const changes=await this.api.collaboration('pending-changes',{peer:s.peer.deviceId});
        if(s.features?.includes('message-changes-v1'))for(const change of changes){const group=change.conversation.startsWith('g:')&&this.group(change.conversation.slice(2));if(group&&!await this.announceGroup(s,group))continue;await this.rpc(s,'message-change',{...change,pending:undefined,kind:'text'});await this.api.collaboration('delivered-change',{id:change.id,peer:s.peer.deviceId});}
        else if(changes.length&&s.features&&!s.changeCompatibilityNotice){s.changeCompatibilityNotice=true;this.error('Update the other computer to synchronize message changes.');}
        await this.flushReactions(s);
        await this.refresh();
        } while (s.flushAgain && !s.closed);
      } finally { s.flushing = false; }
    }
    storyWire(s,story){const modern=s.features?.includes('story-design-v1'),media=!modern&&story.media?.mime==='audio/webm'?undefined:story.media;let text=story.text;if(!modern)text=[text,...(story.design?.layers||[]).map(layer=>layer.text)].filter(Boolean).join('\n').slice(0,1000);if(!media&&!story.image&&!text.trim())text='Update the app to view this story.';return {...story,media,design:modern?story.design:undefined,text,ageMs:Math.max(0,Date.now()-story.at)};}
    wire(message) { return { id: message.id, conversation: message.conversation, sender: message.sender, name: message.name, kind: message.kind,causalAfter:message.causalAfter,ageMs:message.ageReceivedAt!==undefined?Math.max(0,(message.originAgeMs||0)+Date.now()-message.ageReceivedAt):Math.max(0,Date.now()-message.at), text: message.deleted?'Message deleted':message.text,replyTo:message.replyTo,forwardedFrom:message.forwardedFrom,at: message.at }; }
    async createGroup(name, members, existingId,details={}) {
      if (typeof name !== 'string' || !name.trim() || name.length > 60) throw new Error('Enter a group name of up to 60 characters.');
      if(!Array.isArray(members))throw new Error('Invalid group membership.');
      const previous=existingId&&this.group(existingId);if(existingId&&(!previous||previous.owner!==this.self.deviceId))throw new Error('Only the group owner can change members.');
      const candidates=new Map([...this.catalog.contacts,...this.connected(),...(previous?.members||[])].map(p=>[p.deviceId,p]));
      const peers=[...new Set(members)].filter(id=>id!==this.self.deviceId).map(id=>candidates.get(id));if(peers.some(p=>!p))throw new Error('Unknown group contact.');
      const group = { id: existingId||crypto.randomUUID(), name,description:details.description??previous?.description??'',avatar:details.avatar??previous?.avatar??'',background:details.background??previous?.background??'',revision:(previous?.revision||0)+1, owner: this.self.deviceId, members: [this.self, ...peers].map(p => ({ deviceId: p.deviceId, name: p.name })) };
      await this.api.collaboration('group', group);
      await this.refresh();
      for(const peer of peers){const s=this.peer(peer.deviceId);if(s){s.groups.delete(group.id);s.declined.delete(group.id);this.announceGroup(s,group).catch(error=>this.error(error.message));}else{const contact=this.catalog.contacts.find(c=>c.deviceId===peer.deviceId);if(contact?.route)this.connect({...contact.route,deviceId:peer.deviceId,name:peer.name}).catch(()=>{});}}
      return group;
    }
    sendFiles(conversation, selection = 'pick', value,options={}) {
      const operation = this.fileQueue.then(() => this.sendSelectedFiles(conversation, selection, value,options)); this.fileQueue = operation.catch(() => {}); return operation;
    }
    async sendSelectedFiles(conversation, selection = 'pick', value,options={}) {
      if (conversation === `p:${this.self.deviceId}`) {
        await this.ready;
        const message = { id: crypto.randomUUID(), conversation, sender: this.self.deviceId, name: this.self.name, kind: 'file', text: options.text, replyTo: options.replyTo, forwardedFrom: options.forwardedFrom, at: Date.now() };
        const result = await this.api.collaboration('save-attachments', { message, selection, input: value });
        if (result) await this.refresh();
        return result;
      }
      const group = conversation.startsWith('g:') && this.group(conversation.slice(2));
      const ids = this.pendingFor(conversation);
      const attempts=ids.map(id=>this.ensurePeer(id));for(const attempt of attempts)attempt.catch(()=>{});if(!ids.some(id=>this.peer(id)))await Promise.any(attempts);
      const targets = ids.map(id => this.peer(id)).filter(Boolean);
      const first = targets[0]; if (!first) throw new Error('Connect to a contact first.');
      const entries = selection === 'drop' ? await this.api.collaborationDrop(first.id, value) : await this.api.collaborationFiles(first.id, selection, value); if (!entries.length) return;
      const message = { id: crypto.randomUUID(), conversation, sender: this.self.deviceId, name: this.self.name, kind: 'file', text: options.text!==undefined?options.text:entries.slice(0, 12).map(e => e.name).join('\n').slice(0, 7800) + (entries.length > 12 ? `\n+ ${entries.length - 12}` : ''), replyTo:options.replyTo,forwardedFrom:options.forwardedFrom,at: Date.now(), pending: ids };
      Object.assign(message,(await this.api.collaboration('append', { message, outgoing: true })).message);
      await this.api.collaborationFiles(first.id,'attach-sources',{id:message.id,conversation});await this.refresh();
      for (const s of targets) {
        if (group && !await this.announceGroup(s, group)){await this.api.collaboration('failed',{id:message.id,peer:s.peer.deviceId});continue;}
        try { await this.transfer(s, entries, message, first); await this.api.collaboration('delivered', { id: message.id, peer: s.peer.deviceId }); }
        catch (error) { await this.api.collaboration('failed',{id:message.id,peer:s.peer.deviceId});this.error(`${s.peer.name}: ${error.message}`); }
      }
      await this.refresh();
    }
    async transfer(s, entries, message, source = s) {
      if (s.sendingFile) throw new Error('A file transfer is already in progress.'); s.sendingFile = true;
      try {
        await this.rpc(s, 'begin', { entries, message: this.wire(message) }); const total = entries.reduce((n, e) => n + e.size, 0); let sent = 0, reported = 0;
        for (let index = 0; index < entries.length; index++) {
          const entry = entries[index]; let offset = 0, hash = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'; const pending = new Set();
          while (offset < entry.size) {
            if (s.closed) throw new Error('Chat connection closed.');
            while (s.channel.bufferedAmount > 262144) { if (s.closed) throw new Error('Chat connection closed.'); await pause(10); }
            const chunk = await this.api.collaborationFiles(source.id, 'read', { id: entry.id, offset }); if (!chunk.length) throw new Error('The source file could not be read.');
            const request = this.rpc(s, 'write', { index, offset, bytes: chunk.bytes }); pending.add(request); request.then(() => pending.delete(request), () => {});
            offset += chunk.length; sent += chunk.length; if (chunk.hash) hash = chunk.hash;
            if (Date.now() - reported > 400) { reported = Date.now(); this.progress({ conversation: message.conversation, text: 'Transferring files…', percent: Math.floor(sent / Math.max(1, total) * 100) }); }
            if (pending.size >= 8) await Promise.race(pending);
          }
          await Promise.all(pending); await this.rpc(s, 'end-file', { index, hash });
        }
        await this.rpc(s, 'finish'); this.progress({ conversation: message.conversation, text: 'Files sent.' });
      } catch (error) { if (!s.closed) await this.rpc(s, 'cancel').catch(() => {}); throw error; }
      finally { s.sendingFile = false; }
    }
    forwardFile(group, message, attachment) {
      const operation = this.fileQueue.then(() => this.forwardReceivedFile(group, message, attachment)); this.fileQueue = operation.catch(() => {}); return operation;
    }
    async forwardReceivedFile(group, message, attachment) {
      for (const member of group.members) {
        if ([this.self.deviceId, message.sender].includes(member.deviceId)) continue;
        const s = this.peer(member.deviceId); if (!s) { this.error('A group file recipient is offline. The file remains in the group owner’s history.'); continue; }
        try { if (!await this.announceGroup(s, group)) continue; const entries = await this.api.collaborationFiles(s.id, 'received-sources', attachment); await this.transfer(s, entries, message); await this.api.collaboration('delivered', { id: message.id, peer: s.peer.deviceId }); }
        catch (error) { this.error(`${member.name}: ${error.message}`); }
      }
    }
    close(s, reason = 'Chat connection closed.', notifyRemote = true) {
      if (!s || s.closed) return; s.closed = true; clearTimeout(s.timer);clearTimeout(s.textRetry);
      if (notifyRemote) try { s.route.send({ type: 'collab-leave', session: s.id }); } catch {}
      s.pc?.close(); s.route.socket?.close(); for (const p of s.pending.values()) { clearTimeout(p.timer); p.reject(new Error(reason)); } for (const f of s.frames.values()) clearTimeout(f.timer);
      clearInterval(s.previewTimer);s.pending.clear(); s.frames.clear(); s.reject(new Error(reason)); this.sessions.delete(s.id); this.api.collaboration('end', { session: s.id }).catch(() => {}); this.notify();
    }
  }
  window.CollaborationClient = CollaborationClient;
})();
