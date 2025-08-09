// app.js
const api = (path, opts={}) => fetch('/api/'+path, opts).then(r => r.json());
let token = localStorage.getItem('token') || null;
let me = null;
let ws = null;
let currentChat = null;

async function showLoggedIn(user, t) {
  me = user; token = t;
  localStorage.setItem('token', token);
  document.getElementById('authBox').style.display='none';
  document.getElementById('userBox').style.display='block';
  document.getElementById('me').textContent = `Signed in as: ${me.display_name} (${me.email})`;
  await refreshUsers();
  await refreshChats();
  connectWS();
}

async function refreshUsers(){
  const res = await fetch('/api/users', { headers: { 'Authorization': 'Bearer ' + token }});
  const json = await res.json();
  const ul = document.getElementById('usersList'); ul.innerHTML='';
  (json.users || []).forEach(u => {
    const el = document.createElement('div'); el.className='userItem'; el.textContent = u.display_name + ' • ' + u.email;
    el.onclick = async () => {
      // create or open 1:1 chat
      const resp = await fetch('/api/chats', { method:'POST', headers:{ 'Content-Type':'application/json', 'Authorization':'Bearer '+token }, body: JSON.stringify({ memberIds:[u.id], is_group:0 }) });
      const rj = await resp.json();
      await refreshChats();
      openChat(rj.chatId);
    };
    ul.appendChild(el);
  });
}

async function refreshChats(){
  const res = await fetch('/api/my-chats', { headers: { 'Authorization': 'Bearer ' + token }});
  const json = await res.json();
  const cl = document.getElementById('chatsList'); cl.innerHTML='';
  (json.chats || []).forEach(c => {
    const el = document.createElement('div'); el.className='chatItem'; el.textContent = (c.title || c.members || 'Chat #' + c.id);
    el.onclick = () => openChat(c.id);
    cl.appendChild(el);
  });
}

async function openChat(chatId) {
  currentChat = chatId;
  document.getElementById('composer').style.display='flex';
  document.getElementById('messages').innerHTML = 'Loading...';
  const res = await fetch('/api/chats/'+chatId+'/messages', { headers: { 'Authorization':'Bearer '+token }});
  const j = await res.json();
  const mEl = document.getElementById('messages');
  mEl.innerHTML='';
  (j.messages || []).forEach(m => renderMessage(m));
  document.getElementById('chatHeader').textContent = 'Chat #' + chatId;
}

function renderMessage(m) {
  const mEl = document.getElementById('messages');
  const el = document.createElement('div'); el.className='msg ' + (m.sender_id === me.id ? 'me':'other');
  const meta = document.createElement('div'); meta.className='meta'; meta.textContent = `${m.sender_name} • ${new Date(m.created_at).toLocaleTimeString()}`;
  const body = document.createElement('div'); body.className='text'; body.textContent = m.text || '';
  el.appendChild(meta); el.appendChild(body);
  if (m.attachment) {
    const a = document.createElement('a'); a.href = m.attachment; a.textContent = 'Attachment'; a.target='_blank';
    el.appendChild(a);
  }
  mEl.appendChild(el);
  mEl.scrollTop = mEl.scrollHeight;
}

document.getElementById('btnRegister').onclick = async () => {
  const email = document.getElementById('email').value;
  const password = document.getElementById('password').value;
  const display_name = document.getElementById('displayName').value;
  const r = await fetch('/api/register', { method:'POST', headers:{ 'Content-Type':'application/json' }, body: JSON.stringify({ email, password, display_name })});
  const j = await r.json();
  if (j.error) return alert(j.error);
  await showLoggedIn(j.user, j.token);
};

document.getElementById('btnLogin').onclick = async () => {
  const email = document.getElementById('email').value;
  const password = document.getElementById('password').value;
  const r = await fetch('/api/login', { method:'POST', headers:{ 'Content-Type':'application/json' }, body: JSON.stringify({ email, password })});
  const j = await r.json();
  if (j.error) return alert(j.error);
  await showLoggedIn(j.user, j.token);
};

document.getElementById('btnRefreshUsers').onclick = refreshUsers;
document.getElementById('btnNewChat').onclick = () => {
  const uid = prompt('Enter user id to start a chat with: (use Users list)'); if (!uid) return;
  fetch('/api/chats', { method:'POST', headers:{ 'Content-Type':'application/json', 'Authorization':'Bearer '+token }, body: JSON.stringify({ memberIds:[Number(uid)], is_group:0 }) })
    .then(()=>refreshChats());
};
document.getElementById('btnNewGroup').onclick = async () => {
  const title = prompt('Group title'); const ids = prompt('Comma-separated user IDs');
  if (!title || !ids) return;
  const memberIds = ids.split(',').map(s=>Number(s.trim())).filter(Boolean);
  await fetch('/api/chats', { method:'POST', headers:{ 'Content-Type':'application/json', 'Authorization':'Bearer '+token }, body: JSON.stringify({ memberIds, title, is_group:1 })});
  await refreshChats();
};

document.getElementById('sendBtn').onclick = async () => {
  const text = document.getElementById('msgInput').value.trim();
  const file = document.getElementById('fileInput').files[0];
  if (!currentChat) return alert('Open a chat first');
  if (file) {
    const form = new FormData(); form.append('file', file);
    const up = await fetch('/api/upload', { method:'POST', headers:{ 'Authorization':'Bearer '+token }, body: form });
    const j = await up.json();
    // attach as message (simple)
    const r = await fetch('/api/chats/'+currentChat+'/message', { method:'POST', headers:{ 'Content-Type':'application/json', 'Authorization':'Bearer '+token }, body: JSON.stringify({ text: text || '', attachment: j.url })});
    document.getElementById('fileInput').value = '';
    document.getElementById('msgInput').value = '';
    return;
  }
  if (!text) return;
  // send via WS if possible for realtime, else fallback to REST
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type:'message', chatId: currentChat, text }));
  } else {
    await fetch('/api/chats/'+currentChat+'/message', { method:'POST', headers:{ 'Content-Type':'application/json', 'Authorization':'Bearer '+token }, body: JSON.stringify({ text })});
  }
  document.getElementById('msgInput').value = '';
};

function connectWS() {
  if (!token) return;
  ws = new WebSocket((location.protocol === 'https:' ? 'wss':'ws') + '://' + location.host);
  ws.onopen = () => {
    ws.send(JSON.stringify({ type:'auth', token }));
  };
  ws.onmessage = (ev) => {
    const data = JSON.parse(ev.data);
    if (data.type === 'message') {
      renderMessage(data.message);
    } else if (data.type === 'typing') {
      // show typing indicator if desired
    } else if (data.type === 'system') {
      const el = document.createElement('div'); el.className='system'; el.textContent = data.text;
      document.getElementById('messages').appendChild(el);
    }
  };
  ws.onclose = () => console.log('ws closed');
}

(function init(){
  if (token) {
    // try to get user info by calling my-chats (which uses token)
    fetch('/api/my-chats', { headers: { 'Authorization': 'Bearer ' + token }}).then(async r => {
      if (r.status === 200) {
        // fetch user details via /api/users (simple approach)
        const meRes = await fetch('/api/users', { headers: { 'Authorization': 'Bearer ' + token }});
        const users = await meRes.json();
        // we don't have direct /me endpoint; but token contains info stored in localStorage for now
        // Rudimentary: parse token payload
        try {
          const payload = JSON.parse(atob(token.split('.')[1]));
          await showLoggedIn({ id: payload.id, email: payload.email, display_name: payload.email.split('@')[0] }, token);
        } catch(e){ console.warn(e); }
      } else {
        localStorage.removeItem('token'); token = null;
      }
    });
  }
})();
