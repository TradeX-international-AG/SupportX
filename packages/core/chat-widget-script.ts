/**
 * The chat window script the merchant embeds (plugin "Live-Chat", #764F):
 *   <script src="https://<supportx>/chat/widget.js" data-supportx-chat="<key>" async></script>
 * Plain browser JavaScript, no dependencies, in a closed shadow root so shop styles
 * cannot break it (and it cannot break the shop). All text goes in via textContent.
 * The visitor token stays in this browser's localStorage for the shop's origin.
 * A notice mail links back with "#supportx-chat=<token>": the window takes that token,
 * removes it from the address bar and opens.
 */
export const CHAT_WIDGET_JS = String.raw`(function () {
  "use strict";
  var script = document.currentScript || document.querySelector("script[data-supportx-chat]");
  if (!script || window.__supportxChat) return;
  window.__supportxChat = true;
  var key = script.getAttribute("data-supportx-chat") || "";
  var base = new URL(script.src).origin + "/chat/" + encodeURIComponent(key);
  var store = "supportx-chat:" + key;
  var token = null;
  try { token = localStorage.getItem(store); } catch (e) {}
  var resumed = false;
  var hashToken = /(?:^#|&)supportx-chat=(sxc_[A-Za-z0-9_-]{20,60})/.exec(location.hash || "");
  if (hashToken) {
    token = hashToken[1]; resumed = true;
    try { localStorage.setItem(store, token); } catch (e) {}
    try { history.replaceState(null, "", location.pathname + location.search); } catch (e) {}
  }
  var byMail = false;
  var emailSet = false;
  var shown = {};
  var timer = null;

  function call(method, path, body) {
    var headers = { "content-type": "application/json" };
    if (token) headers["x-supportx-chat-token"] = token;
    return fetch(base + path, { method: method, headers: headers, body: body ? JSON.stringify(body) : undefined, credentials: "omit", mode: "cors" })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { if (!r.ok) { var err = new Error(d.message || "Fehler"); err.status = r.status; throw err; } return d; }); });
  }

  var host = document.createElement("div");
  host.style.cssText = "position:fixed;right:20px;bottom:20px;z-index:2147483000";
  var root = host.attachShadow({ mode: "closed" });
  var style = document.createElement("style");
  style.textContent = [
    ":host{all:initial}",
    "*{box-sizing:border-box;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;font-size:14px;line-height:1.4}",
    ".btn{width:56px;height:56px;border-radius:50%;border:0;background:#111;color:#fff;cursor:pointer;box-shadow:0 4px 16px rgba(0,0,0,.25);font-size:22px}",
    ".btn:focus-visible,button:focus-visible,textarea:focus-visible,input:focus-visible{outline:2px solid #2563eb;outline-offset:2px}",
    ".panel{position:absolute;right:0;bottom:68px;width:340px;max-width:calc(100vw - 40px);height:460px;max-height:calc(100vh - 110px);background:#fff;color:#111;border:1px solid #ddd;border-radius:12px;box-shadow:0 8px 32px rgba(0,0,0,.2);display:flex;flex-direction:column;overflow:hidden}",
    ".head{padding:12px 14px;background:#111;color:#fff;display:flex;justify-content:space-between;align-items:center}",
    ".head strong{color:#fff}.x{background:none;border:0;color:#fff;cursor:pointer;font-size:18px}",
    ".log{flex:1;overflow-y:auto;padding:12px;display:flex;flex-direction:column;gap:8px;background:#fafafa}",
    ".m{max-width:85%;padding:8px 10px;border-radius:10px;white-space:pre-wrap;word-wrap:break-word}",
    ".v{align-self:flex-end;background:#111;color:#fff}.s{align-self:flex-start;background:#fff;border:1px solid #e5e5e5}",
    ".note{color:#666;font-size:12px;align-self:center;text-align:center}",
    "form{display:flex;flex-direction:column;gap:6px;padding:10px;border-top:1px solid #eee}",
    "input,textarea{width:100%;padding:8px;border:1px solid #ccc;border-radius:8px;color:#111;background:#fff}",
    "textarea{resize:none;height:64px}",
    ".send{padding:8px;border:0;border-radius:8px;background:#111;color:#fff;cursor:pointer}",
    ".send[disabled]{opacity:.5;cursor:default}",
    ".err{color:#b91c1c;font-size:12px}",
    ".mailrow{display:flex;gap:6px;padding:8px 10px 0}.mailrow input{flex:1}.mailrow button{padding:6px 10px;border:1px solid #111;border-radius:8px;background:#fff;color:#111;cursor:pointer}",
  ].join("");
  root.appendChild(style);

  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }

  var btn = el("button", "btn", "\u{1F4AC}");
  btn.type = "button";
  btn.setAttribute("aria-label", "Chat öffnen");
  btn.setAttribute("aria-expanded", "false");
  var panel = el("div", "panel");
  panel.hidden = true;
  panel.setAttribute("role", "dialog");
  var head = el("div", "head");
  var title = el("strong", "", "Chat");
  var close = el("button", "x", "\u00D7");
  close.type = "button";
  close.setAttribute("aria-label", "Chat schließen");
  head.appendChild(title); head.appendChild(close);
  var log = el("div", "log");
  log.setAttribute("aria-live", "polite");
  var greet = el("div", "m s", "");
  log.appendChild(greet);
  var form = el("form");
  var name = el("input"); name.placeholder = "Ihr Name (optional)"; name.maxLength = 80; name.autocomplete = "name";
  var mail = el("input"); mail.type = "email"; mail.placeholder = "E-Mail (optional)"; mail.maxLength = 254; mail.autocomplete = "email";
  var text = el("textarea"); text.placeholder = "Ihre Nachricht"; text.maxLength = 4000; text.required = true;
  text.setAttribute("aria-label", "Ihre Nachricht");
  var send = el("button", "send", "Senden"); send.type = "submit";
  var err = el("div", "err", "");
  var privacy = el("div", "note", "Ihre Nachricht und die Antwort werden für die Bearbeitung gespeichert.");
  var mailHint = el("div", "note", "");
  form.appendChild(name); form.appendChild(mail); form.appendChild(text); form.appendChild(send); form.appendChild(err); form.appendChild(mailHint); form.appendChild(privacy);
  // After the first message: offer the mail notice if no address was given yet.
  var mailRow = el("form", "mailrow");
  mailRow.hidden = true;
  var later = el("input"); later.type = "email"; later.placeholder = "E-Mail für die Antwort"; later.maxLength = 254; later.autocomplete = "email";
  later.setAttribute("aria-label", "E-Mail für die Antwort");
  var laterBtn = el("button", "", "Speichern"); laterBtn.type = "submit";
  mailRow.appendChild(later); mailRow.appendChild(laterBtn);
  panel.appendChild(head); panel.appendChild(log); panel.appendChild(mailRow); panel.appendChild(form);
  root.appendChild(panel); root.appendChild(btn);

  function render(messages) {
    for (var i = 0; i < messages.length; i++) {
      var m = messages[i];
      if (shown[m.id]) continue;
      shown[m.id] = true;
      log.appendChild(el("div", "m " + (m.from === "visitor" ? "v" : "s"), m.text));
    }
    log.scrollTop = log.scrollHeight;
  }
  function hint() {
    if (!byMail) { mailHint.textContent = ""; mailRow.hidden = true; return; }
    if (!token) { mailHint.textContent = "Mit E-Mail schicken wir die Antwort auch per Mail, falls Sie das Fenster schließen."; mailRow.hidden = true; return; }
    mailHint.textContent = emailSet ? "Sie können das Fenster schließen: Die Antwort kommt dann auch per Mail." : "";
    mailRow.hidden = emailSet;
  }
  function seen(d) { if (d && typeof d.emailSet === "boolean") emailSet = d.emailSet; hint(); }
  function started() { name.hidden = true; mail.hidden = true; hint(); }
  function poll() {
    if (!token) return;
    call("GET", "/messages").then(function (d) { render(d.messages || []); seen(d); }, function (e) {
      if (e.status === 404) { token = null; try { localStorage.removeItem(store); } catch (x) {} name.hidden = false; mail.hidden = false; hint(); }
    });
  }
  function open(on) {
    panel.hidden = !on;
    btn.setAttribute("aria-expanded", on ? "true" : "false");
    if (timer) { clearInterval(timer); timer = null; }
    if (on) { poll(); timer = setInterval(poll, 5000); text.focus(); }
  }
  btn.addEventListener("click", function () { open(panel.hidden); });
  close.addEventListener("click", function () { open(false); btn.focus(); });
  form.addEventListener("submit", function (ev) {
    ev.preventDefault();
    var t = text.value.trim();
    if (!t) return;
    send.disabled = true; err.textContent = "";
    var req = token ? call("POST", "/messages", { text: t }) : call("POST", "/start", { name: name.value, email: mail.value, text: t });
    req.then(function (d) {
      if (d.token) { token = d.token; try { localStorage.setItem(store, token); } catch (e) {} started(); }
      text.value = "";
      render(d.messages || []);
      seen(d);
    }, function (e) { err.textContent = e.message || "Senden ging nicht. Bitte später noch einmal versuchen."; })
      .then(function () { send.disabled = false; });
  });

  mailRow.addEventListener("submit", function (ev) {
    ev.preventDefault();
    var v = later.value.trim();
    if (!v || !token) return;
    laterBtn.disabled = true; err.textContent = "";
    call("POST", "/email", { email: v }).then(function (d) { seen(d); }, function (e) { err.textContent = e.message || "Speichern ging nicht."; })
      .then(function () { laterBtn.disabled = false; });
  });

  call("GET", "").then(function (info) {
    title.textContent = info.title || "Chat";
    greet.textContent = info.greeting || "";
    byMail = !!info.mailNotices;
    if (byMail) mail.placeholder = "E-Mail (optional, für die Antwort per Mail)";
    hint();
    if (token) started();
    document.body.appendChild(host);
    if (resumed) open(true);
  }, function () { /* not allowed on this page or switched off: show nothing */ });
})();
`;
