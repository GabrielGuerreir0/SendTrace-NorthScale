/*
 * Boas-vindas de Ano Novo (2027) — mesmo arquivo no SendTrace, no Atlas e no Portal Tech.
 * Aparece UMA vez por pessoa (por navegador), no primeiro acesso logado até 31/01/2027, e some sozinho depois disso.
 * Uso: <script src="/ano-novo-2027.js" data-eu="/api/eu" defer></script>  (data-eu = rota que diz quem está logado)
 * Fogos em canvas, "2027" dourado e uma mensagem com o primeiro nome. Fecha no X, no botão, no Esc ou tocando fora.
 * Quem pediu menos movimento no sistema vê a versão parada, sem fogos.
 */
(() => {
  const FIM = Date.parse('2027-02-01T03:00:00Z');   // 31/01/2027 23:59 BRT
  if (Date.now() >= FIM || window.__nsAnoNovo2027) return;
  window.__nsAnoNovo2027 = true;
  const tag = document.currentScript;
  const rotaEu = (tag && tag.dataset.eu) || '/api/eu';
  const forcar = /[?&]anonovo=1\b/.test(location.search);   // para conferir a tela sem gastar a vez

  const guardar = {
    ler(k) { try { return localStorage.getItem(k); } catch { return null; } },
    gravar(k) { try { localStorage.setItem(k, new Date().toISOString()); } catch { /* sem armazenamento: mostra e segue */ } },
  };
  const primeiroNome = (s) => {
    const p = String(s || '').trim().split(/[\s._@-]+/)[0] || '';
    return /^[\p{L}']{2,24}$/u.test(p) ? p.charAt(0).toUpperCase() + p.slice(1).toLowerCase() : '';
  };

  async function quemEsta() {
    const r = await fetch(rotaEu, { credentials: 'same-origin', headers: { accept: 'application/json' }, cache: 'no-store' });
    if (!r.ok) return null;
    const d = await r.json();
    const u = d && typeof d.usuario === 'object' && d.usuario ? d.usuario : d || {};
    const login = typeof d.usuario === 'string' ? d.usuario : '';
    const chave = String(u.email || login || u.usuario || '').trim().toLowerCase();
    if (!chave) return null;
    return { chave, nome: primeiroNome(u.nome) || primeiroNome(login) || primeiroNome(u.email) };
  }

  const CSS = `
  .ns27{position:fixed;inset:0;z-index:2147483000;display:grid;place-items:center;font-family:"Clash Display",Inter,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
    background:radial-gradient(120% 90% at 50% 40%,rgba(22,34,92,.86),rgba(5,9,32,.95));backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);
    opacity:0;transition:opacity .5s ease;color:#fff;overflow:hidden}
  .ns27.on{opacity:1}.ns27.sai{opacity:0}
  .ns27 canvas{position:absolute;inset:0;width:100%;height:100%;pointer-events:none}
  .ns27-x{position:absolute;top:18px;right:20px;width:44px;height:44px;border-radius:50%;border:1px solid rgba(255,255,255,.25);background:rgba(255,255,255,.08);
    color:#fff;font-size:22px;line-height:1;cursor:pointer;display:grid;place-items:center;transition:background .2s}
  .ns27-x:hover,.ns27-x:focus-visible{background:rgba(255,255,255,.2);outline:none}
  .ns27-c{position:relative;text-align:center;padding:24px 20px;max-width:min(92vw,760px)}
  .ns27-ano{display:flex;justify-content:center;gap:clamp(6px,1.6vw,18px);margin:0 0 18px;font-weight:800;font-size:clamp(72px,17vw,190px);line-height:1;letter-spacing:-.02em}
  .ns27-ano span{display:inline-block;background:linear-gradient(160deg,#fff6c8 0%,#ffd84d 22%,#f5b400 48%,#c98800 70%,#ffe07a 86%,#fff3b0 100%);
    -webkit-background-clip:text;background-clip:text;color:transparent;filter:drop-shadow(0 6px 0 #9a6400) drop-shadow(0 14px 22px rgba(0,0,0,.45)) drop-shadow(0 0 28px rgba(255,200,60,.35));
    transform:translateY(40px) scale(.6);opacity:0;animation:ns27-entra .9s cubic-bezier(.2,1.4,.4,1) forwards,ns27-boia 3.6s ease-in-out infinite}
  .ns27-ano span:nth-child(1){animation-delay:.15s,1.1s}.ns27-ano span:nth-child(2){animation-delay:.3s,1.5s}
  .ns27-ano span:nth-child(3){animation-delay:.45s,1.3s}.ns27-ano span:nth-child(4){animation-delay:.6s,1.7s}
  .ns27-t{margin:0 0 8px;font-size:clamp(24px,4.4vw,40px);font-weight:700;opacity:0;animation:ns27-sobe .7s ease forwards 1s}
  .ns27-s{margin:0 auto 26px;max-width:520px;font-family:Inter,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;font-size:clamp(15px,2.2vw,18px);line-height:1.55;color:rgba(228,234,255,.86);opacity:0;animation:ns27-sobe .7s ease forwards 1.25s}
  .ns27-b{font:600 16px Inter,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;padding:13px 30px;border:0;border-radius:999px;cursor:pointer;color:#1b1400;
    background:linear-gradient(180deg,#ffe27a,#f5b400);box-shadow:0 10px 28px rgba(245,180,0,.35),inset 0 1px 0 rgba(255,255,255,.6);opacity:0;animation:ns27-sobe .7s ease forwards 1.5s;transition:transform .15s}
  .ns27-b:hover,.ns27-b:focus-visible{transform:translateY(-2px);outline:none}
  .ns27-m{margin-top:14px;font:500 12px/1 "Roboto Mono",ui-monospace,monospace;letter-spacing:.18em;text-transform:uppercase;color:rgba(200,212,255,.55);opacity:0;animation:ns27-sobe .7s ease forwards 1.7s}
  @keyframes ns27-entra{to{transform:none;opacity:1}}
  @keyframes ns27-boia{0%,100%{translate:0 0;rotate:0deg}50%{translate:0 -10px;rotate:-2deg}}
  @keyframes ns27-sobe{from{transform:translateY(12px);opacity:0}to{transform:none;opacity:1}}
  @media (prefers-reduced-motion:reduce){.ns27-ano span,.ns27-t,.ns27-s,.ns27-b,.ns27-m{animation:none;opacity:1;transform:none}}`;

  function fogos(canvas) {
    const ctx = canvas.getContext('2d');
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    let W = 0, H = 0, vivo = true, ultimo = 0, proximo = 0;
    const faiscas = [], foguetes = [], estrelas = [];
    const CORES = ['#ffd84d', '#ff6b6b', '#5ad1ff', '#8b7bff', '#7dffb2', '#ff9f43', '#ffffff'];
    const medir = () => { W = canvas.clientWidth; H = canvas.clientHeight; canvas.width = W * dpr; canvas.height = H * dpr; ctx.setTransform(dpr, 0, 0, dpr, 0, 0); };
    medir();
    window.addEventListener('resize', medir);
    for (let i = 0; i < 70; i++) estrelas.push({ x: Math.random(), y: Math.random(), r: Math.random() * 1.4 + .3, v: Math.random() * .15 + .05, f: Math.random() * 6 });
    const lancar = () => foguetes.push({ x: W * (.06 + Math.random() * .88), y: H + 10, vy: -(H * (.012 + Math.random() * .005)) - 6, alvo: H * (.08 + Math.random() * .42), cor: CORES[(Math.random() * CORES.length) | 0], rastro: [] });
    const estourar = (f) => {
      const n = 120 + ((Math.random() * 70) | 0), anel = Math.random() < .3, v0 = (3.4 + Math.random() * 3) * Math.min(1.25, Math.max(.7, W / 1200));
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2, v = anel ? v0 : v0 * (.35 + Math.random() * .75);
        faiscas.push({ x: f.x, y: f.y, px: f.x, py: f.y, vx: Math.cos(a) * v, vy: Math.sin(a) * v, vida: 1, dec: .007 + Math.random() * .008, cor: Math.random() < .2 ? '#ffffff' : f.cor, estala: Math.random() < .12 });
      }
      clarao = { x: f.x, y: f.y, a: 1, cor: f.cor };
    };
    // Estalo: faísca que explode de novo em pontinhos brancos perto do fim.
    const estalar = (p) => { for (let i = 0; i < 8; i++) { const a = Math.random() * 7; faiscas.push({ x: p.x, y: p.y, px: p.x, py: p.y, vx: Math.cos(a) * 1.3, vy: Math.sin(a) * 1.3, vida: .55, dec: .03, cor: '#fff7d6', estala: false }); } };
    let clarao = null;
    function quadro(t) {
      if (!vivo) return;
      const dt = Math.min(48, t - (ultimo || t)) / 16.7; ultimo = t;
      ctx.globalCompositeOperation = 'source-over';
      ctx.clearRect(0, 0, W, H);
      for (const e of estrelas) { e.f += .03 * dt; e.y += e.v * dt / H * 6; if (e.y > 1) e.y = 0; ctx.globalAlpha = .35 + Math.sin(e.f) * .3; ctx.fillStyle = '#cfe0ff'; ctx.beginPath(); ctx.arc(e.x * W, e.y * H, e.r, 0, 7); ctx.fill(); }
      ctx.globalAlpha = 1;
      if (!proximo) { for (let i = 0; i < 6; i++) setTimeout(lancar, i * 150); proximo = t + 900; }   // salva de abertura
      if (t > proximo) { lancar(); if (Math.random() < .45) lancar(); proximo = t + 380 + Math.random() * 520; }
      if (clarao && clarao.a > 0) {   // clarão do estouro
        const g = ctx.createRadialGradient(clarao.x, clarao.y, 0, clarao.x, clarao.y, 160);
        g.addColorStop(0, `rgba(255,240,200,${.35 * clarao.a})`); g.addColorStop(1, 'rgba(255,240,200,0)');
        ctx.fillStyle = g; ctx.fillRect(clarao.x - 160, clarao.y - 160, 320, 320); clarao.a -= .08 * dt;
      }
      ctx.globalCompositeOperation = 'lighter';
      for (let i = foguetes.length - 1; i >= 0; i--) {
        const f = foguetes[i];
        f.rastro.push([f.x, f.y]); if (f.rastro.length > 14) f.rastro.shift();
        f.y += f.vy * dt; f.vy += .09 * dt; f.x += Math.sin(t / 90 + i) * .4;
        ctx.strokeStyle = 'rgba(255,214,120,.55)'; ctx.lineWidth = 2; ctx.beginPath();
        f.rastro.forEach(([x, y], k) => (k ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.stroke();
        if (f.y <= f.alvo || f.vy >= 0) { estourar(f); foguetes.splice(i, 1); }
      }
      for (let i = faiscas.length - 1; i >= 0; i--) {
        const p = faiscas[i];
        p.px = p.x; p.py = p.y;
        p.x += p.vx * dt; p.y += p.vy * dt; p.vy += .035 * dt; p.vx *= .985; p.vy *= .985; p.vida -= p.dec * dt;
        if (p.estala && p.vida < .3) { p.estala = false; estalar(p); }
        if (p.vida <= 0) { faiscas.splice(i, 1); continue; }
        const brilho = p.vida < .35 ? (Math.random() < .5 ? p.vida : 0) : p.vida;   // cintila no fim
        ctx.globalAlpha = Math.max(0, brilho); ctx.strokeStyle = p.cor; ctx.lineWidth = 1 + p.vida * 1.8;
        ctx.beginPath(); ctx.moveTo(p.px - p.vx * 2.5, p.py - p.vy * 2.5); ctx.lineTo(p.x, p.y); ctx.stroke();
      }
      ctx.globalAlpha = 1;
      requestAnimationFrame(quadro);
    }
    requestAnimationFrame(quadro);
    return () => { vivo = false; window.removeEventListener('resize', medir); };
  }

  function mostrar(nome) {
    const st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
    const el = document.createElement('div');
    el.className = 'ns27'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-label', 'Feliz 2027');
    el.innerHTML = `<canvas aria-hidden="true"></canvas><button class="ns27-x" type="button" aria-label="Fechar">×</button>
      <div class="ns27-c"><div class="ns27-ano" aria-hidden="true"><span>2</span><span>0</span><span>2</span><span>7</span></div>
      <p class="ns27-t"></p>
      <p class="ns27-s">Obrigado por cada entrega em 2026. Que 2027 venha com ainda mais resultado, parceria e coisa boa no ar.</p>
      <button class="ns27-b" type="button">Bora, 2027!</button><div class="ns27-m">Time NorthScale</div></div>`;
    el.querySelector('.ns27-t').textContent = nome ? `Feliz Ano Novo, ${nome}!` : 'Feliz Ano Novo!';
    document.body.appendChild(el);
    const antes = document.activeElement;
    const parar = matchMedia('(prefers-reduced-motion: reduce)').matches ? () => {} : fogos(el.querySelector('canvas'));
    requestAnimationFrame(() => el.classList.add('on'));
    el.querySelector('.ns27-b').focus({ preventScroll: true });
    let fechado = false;
    const fechar = () => {
      if (fechado) return; fechado = true;
      el.classList.add('sai'); document.removeEventListener('keydown', tecla, true);
      setTimeout(() => { parar(); el.remove(); st.remove(); try { antes && antes.focus && antes.focus(); } catch {} }, 520);
    };
    const tecla = (e) => { if (e.key === 'Escape') { e.stopPropagation(); fechar(); } };
    document.addEventListener('keydown', tecla, true);
    el.querySelector('.ns27-x').addEventListener('click', fechar);
    el.querySelector('.ns27-b').addEventListener('click', fechar);
    el.addEventListener('click', (e) => { if (e.target === el) fechar(); });
  }

  async function iniciar() {
    try {
      const eu = await quemEsta();
      if (!eu) return;   // tela de login ou sessão caída: mostra no próximo acesso logado
      const k = `ns-ano-novo-2027:${eu.chave}`;
      if (guardar.ler(k) && !forcar) return;
      if (!forcar) guardar.gravar(k);
      // Dá um instante para a tela do sistema montar por baixo.
      setTimeout(() => mostrar(eu.nome), 700);
    } catch { /* falhou ao saber quem é: não mostra agora */ }
  }
  if (document.readyState === 'complete') iniciar(); else window.addEventListener('load', iniciar);
})();
