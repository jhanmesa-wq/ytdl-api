'use strict';

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');

// ---------- Configuración (variables de entorno) ----------
const PORT = Number(process.env.PORT) || 10000;
const API_KEY = process.env.API_KEY || '';
const MAX_JOBS = Number(process.env.MAX_JOBS) || 2;                    // descargas a la vez
const MAX_MINUTES = Number(process.env.MAX_MINUTES) || 20;             // duración máxima del video
const MAX_MB = Number(process.env.MAX_MB) || 64;                       // peso máximo del archivo
const JOB_TIMEOUT_MS = (Number(process.env.JOB_TIMEOUT_SEC) || 120) * 1000;
const PROXY = process.env.YTDLP_PROXY || '';                           // ej. http://usuario:clave@host:puerto
const COOKIES_B64 = process.env.COOKIES_B64 || '';                     // cookies.txt (formato Netscape) en base64
const AUTO_UPDATE = process.env.AUTO_UPDATE !== 'false';
const JS_RUNTIMES = process.env.JS_RUNTIMES || '';                     // ej. "node" (en Termux)
if (!API_KEY || API_KEY.length < 16) {
  console.error('❌ Falta la variable API_KEY (mínimo 16 caracteres). El servicio no arranca sin clave.');
  process.exit(1);
}

const QUALITIES = [144, 240, 360, 480, 720, 1080];

// Cookies opcionales (se guardan en un archivo temporal con permisos restringidos)
let cookiesPath = '';
if (COOKIES_B64) {
  try {
    cookiesPath = path.join(os.tmpdir(), 'cookies.txt');
    fs.writeFileSync(cookiesPath, Buffer.from(COOKIES_B64, 'base64'), { mode: 0o600 });
    console.log('🍪 Cookies cargadas.');
  } catch (err) {
    console.error('No pude guardar las cookies:', err.message);
    cookiesPath = '';
  }
}

// ---------- Utilidades ----------
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Límite simple de peticiones por IP (por minuto)
const hits = new Map();
function limiter(max) {
  return (req, res, next) => {
    const now = Date.now();
    const list = (hits.get(req.ip) || []).filter((t) => now - t < 60000);
    if (list.length >= max) return res.status(429).json({ ok: false, error: 'rate_limited', message: 'Demasiadas peticiones.' });
    list.push(now);
    hits.set(req.ip, list);
    if (hits.size > 2000) for (const [k, v] of hits) if (!v.some((t) => now - t < 60000)) hits.delete(k);
    next();
  };
}

function auth(req, res, next) {
  if (!safeEqual(req.get('x-api-key') || '', API_KEY)) {
    return res.status(401).json({ ok: false, error: 'unauthorized', message: 'Clave incorrecta.' });
  }
  next();
}

// Solo se aceptan videos de YouTube; se extrae el ID y el link se arma aquí (nada del usuario llega a yt-dlp)
function videoId(input) {
  const s = String(input || '').trim();
  if (/^[\w-]{11}$/.test(s)) return s;

  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;

  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  if (host === 'youtu.be') {
    const id = u.pathname.slice(1).split('/')[0];
    return /^[\w-]{11}$/.test(id) ? id : null;
  }
  if (['youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(host)) {
    const v = u.searchParams.get('v');
    if (v && /^[\w-]{11}$/.test(v)) return v;
    const m = u.pathname.match(/^\/(?:shorts|embed|live)\/([\w-]{11})/);
    return m ? m[1] : null;
  }
  return null;
}

const watchUrl = (id) => `https://www.youtube.com/watch?v=${id}`;

// Descargas simultáneas
let active = 0;
function acquire() {
  if (active >= MAX_JOBS) return false;
  active += 1;
  return true;
}
function release() {
  active = Math.max(0, active - 1);
}
function busy(res) {
  res.set('Retry-After', '15');
  return res.status(503).json({ ok: false, error: 'busy', message: 'El servidor está ocupado. Intenta en unos segundos.' });
}

// Ejecuta yt-dlp sin shell (los argumentos nunca se interpretan como comandos)
function runYtdlp(args, timeoutMs) {
  let child;
  const promise = new Promise((resolve) => {
    child = spawn('yt-dlp', args, { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let out = '';
    let err = '';

    child.stdout.on('data', (d) => {
      out += d;
      if (out.length > 200000) out = out.slice(-200000);
    });
    child.stderr.on('data', (d) => {
      err += d;
      if (err.length > 20000) err = err.slice(-20000);
    });

    const timer = setTimeout(() => {
      kill();
      resolve({ code: -1, out, err, timedOut: true });
    }, timeoutMs);

    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -2, out, err: String(e.message), spawnError: true });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out, err, timedOut: false });
    });
  });

  // Mata a yt-dlp y a todo lo que lanzó (ffmpeg)
  function kill() {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {}
    }
  }

  return { promise, kill: () => child && kill() };
}

function baseArgs() {
  const a = [
    '--no-playlist',
    '--no-warnings',
    '--no-progress',
    '--socket-timeout', '20',
    '--retries', '3',
    '--fragment-retries', '3',
    '--no-mtime',
  ];
  if (PROXY) a.push('--proxy', PROXY);
  if (cookiesPath) a.push('--cookies', cookiesPath);
  for (const r of JS_RUNTIMES.split(',').map((s) => s.trim()).filter(Boolean)) {
    if (/^(deno|node|bun|quickjs)(:[\w\/.\-]+)?$/.test(r)) a.push('--js-runtimes', r);
  }
  return a;
}

// Traduce el error de yt-dlp a un código y un mensaje claros
function classify(raw) {
  const t = String(raw || '').toLowerCase();
  if (/sign in to confirm|not a bot|confirm you.?re not a bot/.test(t)) {
    return ['blocked', 'YouTube bloqueó la IP de este servidor (pide iniciar sesión). Hace falta un proxy (YTDLP_PROXY) o cookies.'];
  }
  if (/http error 429|too many requests/.test(t)) return ['rate_limited', 'YouTube limitó las peticiones de este servidor. Espera un rato.'];
  if (/private video|video is private/.test(t)) return ['private', 'El video es privado.'];
  if (/confirm your age|age-restricted|age restricted|inappropriate for some users/.test(t)) {
    return ['age', 'El video tiene restricción de edad.'];
  }
  if (/not available in your country|blocked it in your country|geo.?restrict/.test(t)) {
    return ['geo', 'El video está bloqueado en el país del servidor.'];
  }
  if (/video unavailable|this video is not available|has been removed|account.*terminated|copyright/.test(t)) {
    return ['unavailable', 'El video no está disponible.'];
  }
  if (/n challenge|signature solving|javascript runtime|ejs/.test(t)) {
    return ['js_runtime', 'yt-dlp no pudo resolver el desafío de YouTube (motor JS o yt-dlp desactualizado).'];
  }
  if (/requested format is not available/.test(t)) return ['format', 'No hay un formato disponible con esa calidad.'];
  return ['failed', 'yt-dlp no pudo descargar el video.'];
}

const STATUS = { bad_url: 400, private: 403, age: 403, geo: 403, unavailable: 404, too_long: 422 };
const statusFor = (code) => STATUS[code] || 502;
const tail = (s) => String(s || '').trim().split('\n').slice(-3).join(' | ').slice(-400);

// ---------- Rutas ----------

// Página de inicio: sirve para comprobar rápido que el servicio responde
app.get('/', (req, res) => res.type('text').send('ytdl-api funcionando ✅'));

// Sin clave: solo dice que el servicio está vivo (Render y los monitores lo usan)
app.get('/health', (req, res) => res.type('text').send('ok'));

function version(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 10000 }, (err, stdout) => resolve(err ? null : String(stdout).split('\n')[0].trim()));
  });
}

app.get('/status', limiter(20), auth, async (req, res) => {
  res.json({
    ok: true,
    ytdlp: await version('yt-dlp', ['--version']),
    deno: await version('deno', ['--version']),
    ffmpeg: await version('ffmpeg', ['-version']),
    active,
    maxJobs: MAX_JOBS,
    proxy: Boolean(PROXY),
    jsRuntimes: JS_RUNTIMES || 'por defecto',
    cookies: Boolean(cookiesPath),
  });
});

// Datos de un video (sirve para comprobar que YouTube responde desde este servidor)
app.get('/info', limiter(30), auth, async (req, res) => {
  const id = videoId(req.query.url);
  if (!id) return res.status(400).json({ ok: false, error: 'bad_url', message: 'Link de YouTube no válido.' });
  if (!acquire()) return busy(res);

  try {
    const { promise } = runYtdlp(
      [...baseArgs(), '--skip-download', '--print', '%(title)s\t%(duration)s\t%(is_live)s\t%(uploader)s', '--', watchUrl(id)],
      60000
    );
    const r = await promise;

    if (r.code !== 0) {
      const [code, message] = classify(r.err);
      return res.status(statusFor(code)).json({ ok: false, error: code, message, detail: tail(r.err) });
    }

    const [title, duration, live, uploader] = r.out.trim().split('\n')[0].split('\t');
    return res.json({
      ok: true,
      id,
      title,
      duration: Number(duration) || 0,
      live: live === 'True',
      uploader: uploader || '',
    });
  } finally {
    release();
  }
});

// Descarga y devuelve el archivo:  GET /download?url=...&type=audio|video&quality=360
app.get('/download', limiter(20), auth, async (req, res) => {
  const id = videoId(req.query.url);
  if (!id) return res.status(400).json({ ok: false, error: 'bad_url', message: 'Link de YouTube no válido.' });

  const type = req.query.type === 'audio' ? 'audio' : 'video';
  let quality = parseInt(req.query.quality, 10);
  if (!QUALITIES.includes(quality)) quality = 360;

  if (!acquire()) return busy(res);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdl-'));
  let finished = false;
  const cleanup = () => {
    if (finished) return;
    finished = true;
    release();
    fs.rmSync(dir, { recursive: true, force: true });
  };

  let job = null;
  // Si el cliente se desconecta antes de tiempo, se cancela todo
  res.on('close', () => {
    if (job) job.kill();
    cleanup();
  });

  try {
    const formatArgs =
      type === 'audio'
        ? ['-f', 'bestaudio/best', '-x', '--audio-format', 'mp3', '--audio-quality', '5']
        : [
            '-f',
            `bv*[height<=${quality}][vcodec^=avc1]+ba[ext=m4a]/b[height<=${quality}][ext=mp4]/bv*[height<=${quality}]+ba/b[height<=${quality}]/w`,
            '--merge-output-format',
            'mp4',
          ];

    job = runYtdlp(
      [
        ...baseArgs(),
        '--match-filter', `!is_live & duration<=${MAX_MINUTES * 60}`,
        '--max-filesize', `${MAX_MB}M`,
        ...formatArgs,
        '-o', path.join(dir, 'out.%(ext)s'),
        '--', watchUrl(id),
      ],
      JOB_TIMEOUT_MS
    );
    const r = await job.promise;
    job = null;

    if (res.writableEnded || res.destroyed) return;

    if (r.timedOut) {
      return res.status(504).json({ ok: false, error: 'timeout', message: 'La descarga tardó demasiado.' });
    }
    if (r.code !== 0) {
      const [code, message] = classify(r.err);
      console.error(`[DL] ${id} falló (${code}):`, tail(r.err));
      return res.status(statusFor(code)).json({ ok: false, error: code, message, detail: tail(r.err) });
    }

    // yt-dlp termina bien aunque el filtro descarte el video (en vivo, muy largo): entonces no hay archivo
    const file = fs
      .readdirSync(dir)
      .filter((f) => f.startsWith('out.') && !f.endsWith('.part') && !f.endsWith('.ytdl'))
      .map((f) => path.join(dir, f))[0];

    if (!file) {
      return res.status(422).json({
        ok: false,
        error: 'too_long',
        message: `El video es una transmisión en vivo, dura más de ${MAX_MINUTES} minutos o pesa más de ${MAX_MB} MB.`,
      });
    }

    const size = fs.statSync(file).size;
    if (size > MAX_MB * 1024 * 1024) {
      return res.status(422).json({ ok: false, error: 'too_big', message: `El archivo pesa más de ${MAX_MB} MB.` });
    }

    const ext = path.extname(file).slice(1) || (type === 'audio' ? 'mp3' : 'mp4');
    res.set('X-Content-Type-Options', 'nosniff');
    res.type(ext === 'mp3' ? 'audio/mpeg' : ext === 'mp4' ? 'video/mp4' : 'application/octet-stream');
    res.download(file, `${id}.${ext}`, (err) => {
      if (err && !res.headersSent) res.status(500).json({ ok: false, error: 'send_failed', message: 'No pude enviar el archivo.' });
    });
  } catch (err) {
    console.error('[DL]', err);
    if (!res.headersSent) res.status(500).json({ ok: false, error: 'internal', message: 'Error interno del servicio.' });
    cleanup();
  }
});

// Cualquier otra ruta: el mensaje dice cuál pidió el cliente (así se ve al instante si la dirección está mal)
app.use((req, res) =>
  res.status(404).json({
    ok: false,
    error: 'not_found',
    message: `La ruta ${req.method} ${req.path} no existe en este servicio.`,
  })
);

// ---------- Mantenimiento ----------

// Borra carpetas temporales viejas (por si el servicio se reinició a mitad de una descarga)
function sweep() {
  try {
    const now = Date.now();
    for (const name of fs.readdirSync(os.tmpdir())) {
      if (!name.startsWith('ytdl-')) continue;
      const p = path.join(os.tmpdir(), name);
      try {
        if (now - fs.statSync(p).mtimeMs > 30 * 60 * 1000) fs.rmSync(p, { recursive: true, force: true });
      } catch {}
    }
  } catch {}
}
sweep();
setInterval(sweep, 10 * 60 * 1000).unref();

// YouTube cambia seguido: yt-dlp se actualiza solo cada día (si no hay descargas en curso)
function updateYtdlp() {
  if (active > 0) return;
  execFile(
    'pip3',
    ['install', '-U', '--no-cache-dir', '--break-system-packages', 'yt-dlp[default]'],
    { timeout: 5 * 60 * 1000 },
    (err, stdout, stderr) => {
      if (err) console.error('[UPDATE] No se pudo actualizar yt-dlp:', String(stderr || err.message).slice(-200));
      else console.log('[UPDATE] yt-dlp al día.');
    }
  );
}
if (AUTO_UPDATE) {
  setTimeout(updateYtdlp, 20000).unref();
  setInterval(updateYtdlp, 24 * 60 * 60 * 1000).unref();
}

app.listen(PORT, () => console.log(`🎬 ytdl-api escuchando en el puerto ${PORT}`));

process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e));
process.on('uncaughtException', (e) => console.error('uncaughtException:', e));
