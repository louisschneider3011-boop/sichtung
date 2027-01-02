// Fragt nach der Admin-PIN, sobald der Server sie verlangt, und wiederholt die Anfrage.
(() => {
  const original = window.fetch.bind(window);
  let asking = null;

  function askPin() {
    return new Promise(resolve => {
      const box = document.createElement('form');
      box.style.cssText = 'position:fixed;inset:0;z-index:99999;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;background:rgba(7,7,11,.96);color:#fff;font-family:sans-serif';
      box.innerHTML = '<b>Admin-PIN</b><input type="password" autocomplete="current-password" style="font-size:18px;padding:12px;border-radius:10px;border:1px solid #444;background:#111;color:#fff"><small style="color:#f88;min-height:1em"></small><button style="font-size:16px;padding:10px 28px;border-radius:20px;border:0;background:#E8A33D">Weiter</button><button type="button" style="background:none;border:0;color:#999">Abbrechen</button>';
      const [input, msg, , cancel] = [box.querySelector('input'), box.querySelector('small'), null, box.querySelectorAll('button')[1]];
      const done = ok => { box.remove(); resolve(ok); };
      cancel.onclick = () => done(false);
      box.onsubmit = async e => {
        e.preventDefault();
        try {
          const res = await original('/api/admin-login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin: input.value }) });
          if (res.ok) return done(true);
          msg.textContent = (await res.json()).error;
        } catch (err) { msg.textContent = 'Verbindung fehlgeschlagen'; }
        input.value = '';
      };
      document.body.appendChild(box);
      input.focus();
    });
  }

  window.fetch = async (input, init) => {
    const res = await original(input, init);
    if (res.status !== 401) return res;
    const data = await res.clone().json().catch(() => null);
    if (!data || !data.pin_required) return res;
    asking = asking || askPin().finally(() => { asking = null; });
    return (await asking) ? original(input, init) : res;
  };
})();
