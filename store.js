/* Contas da Casa — camada de dados fora do Claude.
   Guarda tudo no aparelho (funciona offline) e sincroniza com o Supabase quando há rede.
   Expõe a mesma interface que a app usava no Claude: window.claude.use("db"|"downloads"). */
(function () {
  "use strict";
  const CFG = window.CC_CONFIG || {};
  const LS_DOCS = "cc.docs.v1", LS_SYNC = "cc.lastsync";
  const clone = o => JSON.parse(JSON.stringify(o));
  let docs = {};
  try { docs = JSON.parse(localStorage.getItem(LS_DOCS) || "{}") || {}; } catch (e) { docs = {}; }
  const persist = () => { try { localStorage.setItem(LS_DOCS, JSON.stringify(docs)); } catch (e) { setStatus("erro", "Sem espaço para guardar no aparelho."); } };

  /* ---------- listeners (same shape as the Claude db) ---------- */
  const listeners = [];
  const snapDoc = p => { const d = docs[p]; return { id: p.split("/")[1], exists: !!d, data: () => (d ? clone(d.data) : undefined) }; };
  const snapCol = c => ({ docs: Object.keys(docs).filter(k => k.split("/").length === 2 && k.startsWith(c + "/")).map(snapDoc) });
  function emit(path) {
    for (const l of listeners) {
      if (l.kind === "doc" && l.path === path) l.cb(snapDoc(path));
      else if (l.kind === "col" && path.startsWith(l.path + "/")) l.cb(snapCol(l.path));
    }
  }
  const DB = {
    collection: path => ({ onSnapshot(cb) { const l = { kind: "col", path, cb }; listeners.push(l); setTimeout(() => cb(snapCol(path)), 0); return () => listeners.splice(listeners.indexOf(l), 1); } }),
    doc: path => ({
      onSnapshot(cb) { const l = { kind: "doc", path, cb }; listeners.push(l); setTimeout(() => cb(snapDoc(path)), 0); return () => listeners.splice(listeners.indexOf(l), 1); },
      async set(body) { docs[path] = { data: clone(body), t: Date.now(), dirty: true }; persist(); scheduleFlush(); refreshPill(); }
    })
  };
  const DL = {
    async save({ filename, data, type }) {
      const b = new Blob([data], { type: type || "text/csv;charset=utf-8" });
      const a = document.createElement("a"); a.href = URL.createObjectURL(b); a.download = filename;
      document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
    }
  };
  window.claude = { use: async n => (n === "db" ? DB : n === "downloads" ? DL : null) };

  /* ---------- Supabase sync ---------- */
  const configured = !!(CFG.url && CFG.key && window.supabase);
  const sb = configured ? window.supabase.createClient(CFG.url, CFG.key, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } }) : null;
  let user = null, status = "offline", statusMsg = "", flushTimer = null, busy = false, channel = null;
  const pending = () => Object.values(docs).filter(d => d.dirty).length;
  function setStatus(s, msg) { status = s; statusMsg = msg || ""; refreshPill(); }

  function applyRemote(row) {
    const rt = Date.parse(row.updated_at), loc = docs[row.id];
    if (!loc || (!loc.dirty && rt !== loc.t) || (loc.dirty && rt > loc.t)) {
      docs[row.id] = { data: row.data, t: rt, dirty: false }; persist(); emit(row.id);
    } else if (loc.dirty && rt === loc.t) { loc.dirty = false; persist(); }
  }
  async function pull() {
    const { data, error } = await sb.from("docs").select("id,data,updated_at");
    if (error) throw error;
    for (const row of data) applyRemote(row);
  }
  async function flush() {
    const dirty = Object.entries(docs).filter(([, d]) => d.dirty);
    if (!dirty.length) return;
    const rows = dirty.map(([id, d]) => ({ user_id: user.id, id, data: d.data, updated_at: new Date(d.t).toISOString() }));
    for (let i = 0; i < rows.length; i += 20) {
      const part = rows.slice(i, i + 20);
      const { error } = await sb.from("docs").upsert(part, { onConflict: "user_id,id" });
      if (error) throw error;
      for (const r of part) { const d = docs[r.id]; if (d && new Date(d.t).toISOString() === r.updated_at) d.dirty = false; }
      persist();
    }
  }
  async function sync() {
    if (!sb || !user) { setStatus(user ? "offline" : "sessao"); return; }
    if (!navigator.onLine) { setStatus("offline"); return; }
    if (busy) return; busy = true; setStatus("sync");
    try {
      await flush(); await pull(); await flush();
      try { localStorage.setItem(LS_SYNC, String(Date.now())); } catch (e) {}
      setStatus("ok");
    } catch (e) {
      const m = String(e && (e.message || e.error_description) || e);
      setStatus("erro", /fetch|network|Failed/i.test(m) ? "Sem ligação ao servidor. Fica guardado no aparelho e envia mais tarde." : m);
    } finally { busy = false; }
  }
  function scheduleFlush() { clearTimeout(flushTimer); flushTimer = setTimeout(sync, 900); }
  function listenRealtime() {
    if (!sb || channel) return;
    channel = sb.channel("cc-docs").on("postgres_changes", { event: "*", schema: "public", table: "docs" }, p => { if (p.new && p.new.id) { applyRemote(p.new); refreshPill(); } }).subscribe();
  }
  async function onUser(u) {
    const changed = (u && u.id) !== (user && user.id); user = u || null;
    if (user && changed) { hideLogin(); listenRealtime(); sync(); }
    if (!user) { if (channel) { sb.removeChannel(channel); channel = null; } setStatus("sessao"); }
    refreshPill();
  }
  window.addEventListener("online", sync);
  window.addEventListener("offline", () => setStatus("offline"));
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") sync(); });
  setInterval(() => { if (document.visibilityState === "visible") sync(); }, 60000);

  /* ---------- UI: status pill, login, settings ---------- */
  const css = `
  [hidden]{display:none!important}
  .cc-pill{position:fixed;left:max(14px,calc(env(safe-area-inset-left,0px) + 14px));bottom:calc(16px + env(safe-area-inset-bottom,0px));z-index:40;display:flex;align-items:center;gap:7px;min-height:40px;padding:8px 13px;border-radius:99px;border:1px solid #E0E7EA;background:#fff;color:#22323A;font:600 13px "Overpass","Segoe UI",system-ui,sans-serif;box-shadow:0 3px 12px rgba(34,50,58,.12);cursor:pointer}
  .cc-pill i{width:9px;height:9px;border-radius:50%;background:#7D8B94;flex:none}
  .cc-pill.ok i{background:#3E9E62}.cc-pill.sync i{background:#3AA0CC}.cc-pill.erro i{background:#D65A52}.cc-pill.offline i{background:#E2893A}
  .cc-ov{position:fixed;inset:0;z-index:70;background:#F5F8F8;display:flex;align-items:center;justify-content:center;padding:20px max(16px,env(safe-area-inset-right,0px)) 20px max(16px,env(safe-area-inset-left,0px));overflow:auto}
  .cc-ov.dim{background:rgba(34,50,58,.28)}
  .cc-card{background:#fff;border:1px solid #E0E7EA;border-radius:16px;padding:22px;width:100%;max-width:420px;display:grid;gap:12px;color:#22323A;font:15px/1.45 "Overpass","Segoe UI",system-ui,sans-serif;box-shadow:0 8px 30px rgba(34,50,58,.12)}
  .cc-card h2{margin:0;font-size:26px;font-weight:800}.cc-card p{margin:0;color:#5F6F77;font-size:14px}
  .cc-card label{display:grid;gap:5px;font-size:13px;font-weight:700;color:#5F6F77}
  .cc-card input{border:1px solid #E0E7EA;border-radius:9px;padding:11px 12px;font:16px "Overpass",system-ui,sans-serif;color:#22323A;background:#fff;width:100%}
  .cc-card button{min-height:44px;border-radius:10px;border:1px solid #E0E7EA;background:#fff;font:700 15px "Overpass",system-ui,sans-serif;color:#22323A;cursor:pointer}
  .cc-card button.pri{background:#3F8AA6;border-color:#3F8AA6;color:#fff}
  .cc-card button.del{color:#D65A52;border-color:#F5CDCB}
  .cc-card .row{display:grid;grid-template-columns:1fr 1fr;gap:8px}
  .cc-card .msg{font-size:14px;min-height:1.2em}.cc-card .msg.err{color:#D65A52}.cc-card .msg.ok{color:#3E9E62}
  .cc-card .kv{display:grid;grid-template-columns:auto 1fr;gap:4px 12px;font-size:14px}.cc-card .kv b{text-align:right}
  .cc-card :focus-visible{outline:2px solid #3AA0CC;outline-offset:2px}
  .cc-logo{display:flex;gap:4px;flex-wrap:wrap;width:44px}.cc-logo i{display:block;width:20px;height:12px;border-radius:2px}`;
  const st = document.createElement("style"); st.textContent = css; document.head.appendChild(st);
  const $ = (s, r) => (r || document).querySelector(s);
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  let pill = null;
  function refreshPill() {
    if (!document.body) return;
    if (!pill) { pill = document.createElement("button"); pill.type = "button"; pill.className = "cc-pill"; pill.onclick = openPanel; document.body.appendChild(pill); }
    const n = pending();
    const txt = !configured ? "Configurar" : !user ? "Entrar" : status === "sync" ? "A sincronizar…" : status === "erro" ? "Erro de sincronização" : status === "offline" || !navigator.onLine ? `Offline${n ? " · " + n + " por enviar" : ""}` : n ? `${n} por enviar` : "Sincronizado";
    pill.className = "cc-pill " + (!user ? "" : !navigator.onLine ? "offline" : status);
    pill.innerHTML = `<i aria-hidden="true"></i><span>${esc(txt)}</span>`;
    pill.setAttribute("aria-label", "Sincronização: " + txt);
  }
  let ov = null;
  function overlay(html, dim) {
    if (!ov) { ov = document.createElement("div"); document.body.appendChild(ov); }
    ov.className = "cc-ov" + (dim ? " dim" : ""); ov.innerHTML = `<div class="cc-card" role="dialog" aria-modal="true">${html}</div>`; ov.hidden = false;
    if (dim) ov.onclick = e => { if (e.target === ov) hideLogin(); };
    else ov.onclick = null;
  }
  function hideLogin() { if (ov) ov.hidden = true; }
  const logo = `<div class="cc-logo" aria-hidden="true"><i style="background:#3E9E62"></i><i style="background:#D65A52"></i><i style="background:#E2893A"></i><i style="background:#9B6FC6"></i></div>`;

  function showLogin(msg, ok) {
    if (!configured) {
      overlay(`${logo}<h2>Falta ligar ao Supabase</h2><p>Abre o ficheiro <b>config.js</b> no GitHub e cola o <b>Project URL</b> e a chave <b>anon / publishable</b> do teu projeto Supabase (Project Settings → API). Depois recarrega esta página.</p>
        ${Object.keys(docs).length ? `<button type="button" id="ccLocal">Continuar só neste aparelho</button>` : ""}`);
      const b = $("#ccLocal"); if (b) b.onclick = hideLogin; return;
    }
    overlay(`${logo}<h2>Contas da Casa</h2><p>Entra com a tua conta para teres os mesmos dados no telemóvel e no computador.</p>
      <form id="ccLogin" style="display:grid;gap:12px">
        <label>Email<input id="ccEmail" type="email" autocomplete="email" required></label>
        <label>Palavra-passe<input id="ccPass" type="password" autocomplete="current-password" minlength="6" required></label>
        <div class="msg ${ok ? "ok" : "err"}" id="ccMsg" role="status">${esc(msg || "")}</div>
        <button class="pri" type="submit">Entrar</button>
        <button type="button" id="ccSignup">Criar conta (primeira vez)</button>
        ${Object.keys(docs).length ? `<button type="button" id="ccLocal">Continuar sem sessão (só neste aparelho)</button>` : ""}
      </form>`);
    const m = $("#ccMsg");
    $("#ccLogin").onsubmit = async e => {
      e.preventDefault(); m.className = "msg"; m.textContent = "A entrar…";
      const { error } = await sb.auth.signInWithPassword({ email: $("#ccEmail").value.trim(), password: $("#ccPass").value });
      if (error) { m.className = "msg err"; m.textContent = /confirm/i.test(error.message) ? "Ainda não confirmaste o email. Abre o link que o Supabase te enviou." : /invalid/i.test(error.message) ? "Email ou palavra-passe errados." : error.message; }
    };
    $("#ccSignup").onclick = async () => {
      const email = $("#ccEmail").value.trim(), password = $("#ccPass").value;
      if (!email || password.length < 6) { m.className = "msg err"; m.textContent = "Escreve o email e uma palavra-passe com pelo menos 6 caracteres."; return; }
      m.className = "msg"; m.textContent = "A criar conta…";
      const { data, error } = await sb.auth.signUp({ email, password, options: { emailRedirectTo: location.origin + location.pathname } });
      if (error) { m.className = "msg err"; m.textContent = error.message; return; }
      if (!data.session) { m.className = "msg ok"; m.textContent = "Conta criada. Confirma o email (vê a caixa de entrada) e depois entra aqui."; }
    };
    const b = $("#ccLocal"); if (b) b.onclick = hideLogin;
  }

  function openPanel() {
    if (!configured || !user) { showLogin(); return; }
    const last = +(localStorage.getItem(LS_SYNC) || 0), n = pending();
    overlay(`<h2>Sincronização</h2>
      <div class="kv"><span>Conta</span><b>${esc(user.email || "")}</b><span>Estado</span><b>${esc(status === "ok" ? "Sincronizado" : status === "sync" ? "A sincronizar" : status === "erro" ? "Erro" : "Offline")}</b>
      <span>Por enviar</span><b>${n}</b><span>Última sincronização</span><b>${last ? new Date(last).toLocaleString("pt-PT") : "—"}</b></div>
      ${statusMsg ? `<p class="msg err">${esc(statusMsg)}</p>` : ""}
      <button class="pri" type="button" id="ccNow">Sincronizar agora</button>
      <div class="row"><button type="button" id="ccExp">Exportar cópia</button><button type="button" id="ccImpB">Importar cópia</button></div>
      <input type="file" id="ccImp" accept=".json,application/json" hidden>
      <div class="msg" id="ccMsg" role="status"></div>
      <div class="row"><button type="button" id="ccOut" class="del">Terminar sessão</button><button type="button" id="ccClose">Fechar</button></div>`, true);
    const m = $("#ccMsg");
    $("#ccClose").onclick = hideLogin;
    $("#ccNow").onclick = async () => { await sync(); openPanel(); };
    $("#ccExp").onclick = () => {
      const out = { app: "contas-da-casa", versao: 1, exportado: new Date().toISOString(), docs: {} };
      for (const k in docs) out.docs[k] = docs[k].data;
      const d = new Date(), p = x => String(x).padStart(2, "0");
      DL.save({ filename: `contas-da-casa-copia-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.json`, data: JSON.stringify(out), type: "application/json" });
      m.className = "msg ok"; m.textContent = "Cópia descarregada.";
    };
    $("#ccImpB").onclick = () => $("#ccImp").click();
    $("#ccImp").onchange = e => {
      const f = e.target.files[0]; if (!f) return;
      const rd = new FileReader();
      rd.onload = () => {
        let j; try { j = JSON.parse(rd.result); } catch (x) { m.className = "msg err"; m.textContent = "O ficheiro não é uma cópia válida."; return; }
        const ds = j && j.docs; if (!ds || typeof ds !== "object") { m.className = "msg err"; m.textContent = "O ficheiro não é uma cópia da Contas da Casa."; return; }
        const keys = Object.keys(ds).filter(k => /^(meses|app)\/[\w.-]+$/.test(k));
        m.className = "msg"; m.innerHTML = `Isto vai substituir ${keys.length} documentos (meses, corretoras e definições) por estes. <button type="button" id="ccImpOk" class="del" style="margin-top:8px;width:100%">Confirmar importação</button>`;
        $("#ccImpOk").onclick = () => {
          const t = Date.now();
          for (const k of keys) { docs[k] = { data: ds[k], t, dirty: true }; }
          persist(); keys.forEach(emit); sync();
          m.className = "msg ok"; m.textContent = `Importados ${keys.length} documentos. A enviar para o servidor…`;
        };
      };
      rd.readAsText(f);
    };
    let confirmOut = false;
    $("#ccOut").onclick = async () => {
      if (!confirmOut) { confirmOut = true; $("#ccOut").textContent = pending() ? `Há ${pending()} alterações por enviar: sair mesmo?` : "Confirmar: sair e limpar este aparelho"; return; }
      await sb.auth.signOut(); docs = {}; persist(); try { localStorage.removeItem(LS_SYNC); } catch (e) {}
      location.reload();
    };
  }

  /* ---------- boot ---------- */
  function boot() {
    refreshPill();
    if (!configured) { if (!Object.keys(docs).length) showLogin(); return; }
    sb.auth.getSession().then(({ data }) => { onUser(data.session && data.session.user); if (!data.session) showLogin(); });
    sb.auth.onAuthStateChange((_e, session) => onUser(session && session.user));
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot); else boot();
  if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("./sw.js").catch(() => {});
})();
