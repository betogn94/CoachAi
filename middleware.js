// Edge Middleware (Vercel) — SOLO la raíz. Los scrapers de preview de links
// (WhatsApp, Facebook, Telegram, etc.) NO ejecutan el JavaScript de la app, así
// que nunca ven el logo/tema King que la app aplica en runtime → mostraban el
// ícono default (violeta) para TODOS los subdominios. Acá les servimos un HTML
// mínimo con las Open Graph tags correctas SEGÚN el subdominio (King = rosado).
// Los usuarios reales NO se ven afectados: si no es un bot de preview, passthrough
// (se sirve el index.html de siempre). Ante cualquier error → passthrough (nunca
// rompemos la carga de la app).
export const config = { matcher: '/' };

// User-Agents de los scrapers de PREVIEW social. NO incluimos googlebot/bingbot
// a propósito (que indexen la app real, no este HTML mínimo).
const PREVIEW_BOTS = /whatsapp|facebookexternalhit|facebot|twitterbot|linkedinbot|telegrambot|slackbot|slack-imgproxy|discordbot|embedly|pinterest|redditbot|vkshare|skypeuripreview|whatsapp|applebot/i;

function ogHtml({ title, desc, image, url }) {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return `<!DOCTYPE html>
<html lang="es"><head><meta charset="utf-8">
<title>${esc(title)}</title>
<meta property="og:type" content="website">
<meta property="og:site_name" content="CoachAI Pro">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:image" content="${esc(image)}">
<meta property="og:image:width" content="512">
<meta property="og:image:height" content="512">
<meta property="og:url" content="${esc(url)}">
<meta name="twitter:card" content="summary">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(desc)}">
<meta name="twitter:image" content="${esc(image)}">
</head><body></body></html>`;
}

// Coaches de marca SIN subdominio: iPhone, al "Agregar a inicio", toma el
// nombre, el ícono y la dirección de inicio del <link rel="manifest"> que vino
// en el HTML (NO del que la app cambia después por JS) → la app instalada abría
// con el login clásico. Para esos coaches servimos el index.html con su manifest
// ya escrito en el <head>. Se activa con ?tenant=<slug> o con la cookie
// cai_tenant que la app deja cuando la alumna es de ese coach.
const MARCAS_SIN_SUBDOMINIO = {
  arete: {
    manifest: '/manifest-arete.json',
    titulo: 'Team Areté',
    icono: '/tenants/arete/icon-arete-180.png',
  },
  fb: {
    manifest: '/manifest-fb.json',
    titulo: 'FB Entrenamientos',
    icono: '/tenants/fb/icon-fb-180.png',
  },
};

function slugDeMarca(request) {
  const url = new URL(request.url);
  const q = url.searchParams.get('tenant');
  if (q) return MARCAS_SIN_SUBDOMINIO[q] ? q : null;   // un ?tenant explícito manda
  const m = (request.headers.get('cookie') || '').match(/(?:^|;\s*)cai_tenant=([a-z0-9-]+)/i);
  return m && MARCAS_SIN_SUBDOMINIO[m[1]] ? m[1] : null;
}

async function htmlDeMarca(request, slug) {
  const t = MARCAS_SIN_SUBDOMINIO[slug];
  const resp = await fetch(new URL('/index.html', request.url), { cache: 'no-store' });
  if (!resp.ok) return null;
  let html = await resp.text();
  const antes = html;
  html = html
    .replace('<link rel="manifest" href="/manifest.json">', '<link rel="manifest" href="' + t.manifest + '">')
    .replace('<meta name="apple-mobile-web-app-title" content="CoachAI Pro">', '<meta name="apple-mobile-web-app-title" content="' + t.titulo + '">')
    .replace('<link rel="apple-touch-icon" href="/apple-touch-icon.png">', '<link rel="apple-touch-icon" href="' + t.icono + '">');
  if (html === antes) return null;   // el HTML cambió de forma → no tocamos nada
  return new Response(html, {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-cai-marca': slug,
    },
  });
}

export default async function middleware(request) {
  try {
    const ua = request.headers.get('user-agent') || '';
    const host = (request.headers.get('host') || '').toLowerCase();
    const base = 'https://' + (host || 'coachaipro.ai') + '/';
    const isKing = /^king\./.test(host);
    const isCom = /(^|\.)coachaipro\.com$/.test(host);   // landing B2B (coaches y gimnasios)

    if (!PREVIEW_BOTS.test(ua)) {
      // Usuario real. En coachaipro.com la raíz sirve la LANDING 3D (/landing/index.html; sus recursos
      // usan rutas absolutas /landing/…). Rollback: volver a '/index-landing.html' (la landing anterior).
      // Hace falta rewrite acá en el middleware: los rewrites de vercel.json corren
      // DESPUÉS del filesystem, y "/" ya matchea index.html (la app) → nunca aplicarían.
      if (isCom) {
        return new Response(null, {
          headers: { 'x-middleware-rewrite': new URL('/landing/index.html', request.url).toString() },
        });
      }
      // coachaipro.ai + coach de marca sin subdominio → HTML con su manifest.
      if (!/^(king|salma)./.test(host)) {
        const slug = slugDeMarca(request);
        if (slug) {
          try { const r = await htmlDeMarca(request, slug); if (r) return r; } catch (e) {}
        }
      }
      return;   // resto de hosts → passthrough (la app de siempre)
    }

    const html = isCom
      ? ogHtml({
          title: 'CoachAI Pro — Tu propia app con IA para coaches y gimnasios',
          desc: 'Nutrición, entrenamiento y seguimiento diario con IA, bajo tu marca. Vos supervisás; la IA hace el trabajo pesado.',
          image: 'https://coachaipro.ai/icon-512.png',
          url: base,
        })
      : isKing
      ? ogHtml({
          title: 'Método King · CoachAI Pro',
          desc: 'Del Mapa Estético a tu transformación: tu plan, tu progreso y tu Índice de Armonía, todo en un solo lugar.',
          image: 'https://coachaipro.ai/tenants/jesus/icon-512.png',
          url: base,
        })
      : ogHtml({
          title: 'CoachAI Pro — Tu entrenador personal con IA',
          desc: 'Tu plan de nutrición y entrenamiento personalizado con IA, con seguimiento diario.',
          image: 'https://coachaipro.ai/icon-512.png',
          url: base,
        });

    return new Response(html, {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300' },
    });
  } catch (e) {
    return;   // ante cualquier error → passthrough, jamás romper la app
  }
}
