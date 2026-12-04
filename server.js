require("dotenv").config();
const express = require("express");
const cors = require("cors");
const compression = require("compression");
const path = require("path");
const cache = require("./cache");
const geocoding = require("./geocoding");
const jadwal = require("./jadwal");
const toko = require("./toko");
const juzData = require("./data/juz.json");

const app = express();
app.use(compression());
app.use(cors({ origin: process.env.FRONTEND_ORIGIN || "http://localhost:5173" }));
app.use(express.json());

// ============================ RATE LIMIT ============================
// Rate limit ringan: 60 request/menit per IP untuk /api/lokasi/*
const rateLimitStore = {}; // ip -> { count, windowStart }

function rateLimitMiddleware(req, res, next) {
  const ip = req.ip || req.connection.remoteAddress || "unknown";
  const now = Date.now();
  const WINDOW_MS = 60 * 1000; // 60 detik
  const MAX_REQUESTS = 60;

  // Bersihkan entri yang sudah kedaluwarsa
  if (!rateLimitStore[ip] || now - rateLimitStore[ip].windowStart > WINDOW_MS) {
    rateLimitStore[ip] = { count: 0, windowStart: now };
  }

  rateLimitStore[ip].count++;

  if (rateLimitStore[ip].count > MAX_REQUESTS) {
    return res.status(429).json({
      error: "Terlalu banyak request. Silakan coba lagi nanti.",
    });
  }

  next();
}

const ENV = process.env.QF_ENV || "prelive";
const AUTH_BASE = {
  prelive: "https://prelive-oauth2.quran.foundation",
  production: "https://oauth2.quran.foundation",
}[ENV];
const API_BASE = {
  prelive: "https://apis-prelive.quran.foundation",
  production: "https://apis.quran.foundation",
}[ENV];

if (!AUTH_BASE) throw new Error("QF_ENV harus 'prelive' atau 'production'");

// ============================ TOKEN ============================
// Token OAuth di-cache per scope sampai mendekati kedaluwarsa
// (expires_in - 60 detik). Hanya satu permintaan token berjalan per scope
// (de-duplikasi via inflightToken), jadi tidak ada banjir permintaan token.
const tokenCache = {}; // scope -> { token, expiresAt }
const inflightToken = {}; // scope -> Promise<string>

function buildBasicAuth() {
  return Buffer.from(
    `${process.env.QF_CLIENT_ID}:${process.env.QF_CLIENT_SECRET}`
  ).toString("base64");
}

async function getAccessToken(scope) {
  const key = scope || "default";
  const cached = tokenCache[key];
  // masih valid: sisa > 60 detik
  if (cached?.token && Date.now() < cached.expiresAt - 60_000) return cached.token;

  // sudah ada permintaan token berjalan untuk scope ini -> bagi promise yang sama
  if (inflightToken[key]) return inflightToken[key];

  inflightToken[key] = (async () => {
    const res = await fetch(`${AUTH_BASE}/oauth2/token`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${buildBasicAuth()}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        // key "default" bukan scope; pakai QF_SCOPE / content.quran.read
        scope: key === "default" ? process.env.QF_SCOPE || "content.quran.read" : scope,
      }),
    });

    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(
        `Gagal ambil token (HTTP ${res.status}): ${body.error || ""} ${body.error_description || ""}`
      );
    }

    const data = await res.json();
    tokenCache[key] = {
      token: data.access_token,
      expiresAt: Date.now() + data.expires_in * 1000,
    };
    return data.access_token;
  })().finally(() => {
    delete inflightToken[key];
  });

  return inflightToken[key];
}

function clearToken(scope) {
  const key = scope || "default";
  delete tokenCache[key];
}

// ============================ UPSTREAM ============================
async function qfGet(path, scope) {
  const token = await getAccessToken(scope);
  return fetch(`${API_BASE}/content/api/v4${path}`, {
    headers: {
      "x-auth-token": token,
      "x-client-id": process.env.QF_CLIENT_ID,
    },
  });
}

// ambil JSON dari upstream; kalau 401 buang token cache scope & coba sekali lagi.
// Melempar error bila akhirnya gagal (dipakai cache.fetchCached untuk stale-if-error).
async function qfFetchJsonUpstream(path, scope, label) {
  let r = await qfGet(path, scope);
  if (r.status === 401) {
    clearToken(scope);
    r = await qfGet(path, scope);
  }
  if (!r.ok) {
    const body = await r.text().catch(() => "");
    throw new Error(
      `Upstream ${label} HTTP ${r.status}: ${body.slice(0, 200)}`
    );
  }
  return r.json();
}

// helper lama: ambil JSON dari upstream lalu kirim langsung ke res
// (dipakai endpoint detail surat yang tidak dicache)
async function qfFetchJson(path, res, errorMessage, scope) {
  try {
    const data = await qfFetchJsonUpstream(path, scope, path);
    return res.json(data);
  } catch (err) {
    console.error(err.message);
    return res.status(500).json({ error: errorMessage });
  }
}

// ============================ HTTP UTIL ============================
// kirim JSON dengan Cache-Control + ETag; dukung 304 (If-None-Match)
function sendJson(res, body, { etag, notModified, status = 200, warn = false } = {}) {
  res.status(status);
  res.setHeader(
    "Cache-Control",
    "public, max-age=3600, stale-while-revalidate=86400"
  );
  if (etag) {
    res.setHeader("ETag", etag);
    if (notModified) {
      res.status(304);
      res.end();
      return;
    }
  }
  if (warn) {
    // tandai sumber stale bila upstream gagal
    res.setHeader("X-Cache-Source", warn);
  }
  res.json(body);
}

function logRequest(label, source, ms) {
  // Level dari .env: LOG_LEVEL = silent | warn | debug (default warn)
  // - silent: tidak ada log request
  // - warn: hanya request lambat (> 1000ms), stale, atau error
  // - debug: semua request (seperti sebelumnya)
  const level = process.env.LOG_LEVEL || "warn";
  if (level === "silent") return;
  if (level === "debug") {
    console.log(`${label} ${source} ${ms}ms`);
    return;
  }
  // level warn
  const isError = source === "error";
  const isStale = source === "stale";
  const isSlow = ms > 1000;
  if (isError || isStale || isSlow) {
    console.log(`${label} ${source} ${ms}ms`);
  }
}

// ============================ ENDPOINTS ============================
app.get("/api/health", (req, res) => res.json({ ok: true }));

// daftar semua surat (hanya field yang dipakai frontend)
app.get("/api/surah", async (req, res) => {
  const t0 = Date.now();
  const key = "surah";
  try {
    const { value, source } = await cache.fetchCached(
      key,
      cache.TTL.surah,
      () =>
        qfFetchJsonUpstream("/chapters?language=id", "default", "surat"),
      "surah"
    );
    // kecilkan payload: field yang dipakai frontend saja, nama tetap
    const chapters = (value.chapters || []).map((c) => ({
      id: c.id,
      name_simple: c.name_simple,
      name_arabic: c.name_arabic,
      verses_count: c.verses_count,
      revelation_place: c.revelation_place,
      bismillah_pre: c.bismillah_pre,
      translated_name: { name: c.translated_name?.name },
    }));
    const etag = cache.computeEtag({ chapters });
    sendJson(res, { chapters }, {
      etag,
      notModified: req.headers["if-none-match"] === etag,
      warn: source === "stale" ? "stale" : undefined,
    });
    logRequest("GET /api/surah", source, Date.now() - t0);
  } catch (err) {
    console.error("GET /api/surah gagal:", err.message);
    res.status(500).json({ error: "Gagal ambil data surat" });
  }
});

// detail satu surat
app.get("/api/surah/:id", (req, res) =>
  qfFetchJson(
    `/chapters/${encodeURIComponent(req.params.id)}?language=id`,
    res,
    "Gagal ambil surat"
  )
);

// ayat per surat (teks Arab + terjemahan Indonesia + kata per ayat)

// Muat data IndoPak (font Nastaleeq/KFGQPCNastaleeq) dari frontend docs.
let indoPakData = {};
try {
  const pathIndoPak = path.resolve(__dirname, "../quran_frontend/docs/data/indopak.json");
  indoPakData = require(pathIndoPak);
  console.log("[IndoPak] Data dimuat dari:", pathIndoPak, "| entri:", Object.keys(indoPakData).length);
} catch (e) {
  console.warn("[IndoPak] Gagal memuat indopak.json, semua ayat akan fallback ke Utsmani:", e.message);
}

app.get("/api/surah/:id/ayat", async (req, res) => {
  const t0 = Date.now();
  const id = req.params.id;
  const key = `verses:${id}`;
  const upstreamPath =
    `/verses/by_chapter/${encodeURIComponent(id)}` +
    `?language=id&words=true&word_fields=text_uthmani&fields=text_uthmani&translations=33&per_page=300`;
  try {
    const { value, source } = await cache.fetchCached(
      key,
      cache.TTL.verses,
      async () => {
        const data = await qfFetchJsonUpstream(upstreamPath, "default", "ayat");
        // petakan words -> { position, text, type } (sebelum disimpan ke cache)
        if (data.verses) {
          for (const v of data.verses) {
            if (Array.isArray(v.words)) {
              v.words = v.words.map((w) => ({
                position: w.position,
                text: w.text_uthmani ?? w.text ?? "",
                type: w.char_type_name ?? "word",
              }));
            }
            // Tambahkan teks IndoPak/Nastaleeq berdasarkan verse_key (fallback "" bila tidak ada)
            v.text_indopak = (v.verse_key && indoPakData[v.verse_key] && indoPakData[v.verse_key].text) || "";
          }
        }
        return data;
      },
      `ayat ${id}`
    );
    const etag = cache.computeEtag(value);
    sendJson(res, value, {
      etag,
      notModified: req.headers["if-none-match"] === etag,
      warn: source === "stale" ? "stale" : undefined,
    });
    logRequest(`GET /api/surah/${id}/ayat`, source, Date.now() - t0);
  } catch (err) {
    console.error(`GET /api/surah/${id}/ayat gagal:`, err.message);
    res.status(500).json({ error: "Gagal ambil ayat" });
  }
});

// daftar qari (reciter) — scope audio
app.get("/api/reciters", async (req, res) => {
  const t0 = Date.now();
  const key = "reciters";
  try {
    const { value, source } = await cache.fetchCached(
      key,
      cache.TTL.reciters,
      () =>
        qfFetchJsonUpstream(
          "/resources/chapter_reciters",
          "content.audio.read",
          "daftar qari"
        ),
      "reciters"
    );
    const etag = cache.computeEtag(value);
    sendJson(res, value, {
      etag,
      notModified: req.headers["if-none-match"] === etag,
      warn: source === "stale" ? "stale" : undefined,
    });
    logRequest("GET /api/reciters", source, Date.now() - t0);
  } catch (err) {
    console.error("GET /api/reciters gagal:", err.message);
    res.status(500).json({ error: "Gagal ambil daftar qari" });
  }
});

// rekaman bacaan satu surat (audio + timestamps per ayat) — scope audio
app.get("/api/audio/chapter/:reciterId/:chapterId", async (req, res) => {
  const { reciterId, chapterId } = req.params;
  // validasi angka, hindari path tidak valid ke API upstream
  if (!/^\d+$/.test(reciterId) || !/^\d+$/.test(chapterId)) {
    return res.status(400).json({ error: "ID tidak valid" });
  }
  const t0 = Date.now();
  const key = `audio:${reciterId}:${chapterId}`;
  try {
    const { value, source } = await cache.fetchCached(
      key,
      cache.TTL.audio,
      () =>
        qfFetchJsonUpstream(
          `/chapter_recitations/${reciterId}/${chapterId}?segments=true`,
          "content.audio.read",
          "audio"
        ),
      `${key}`
    );
    const etag = cache.computeEtag(value);
    sendJson(res, value, {
      etag,
      notModified: req.headers["if-none-match"] === etag,
      warn: source === "stale" ? "stale" : undefined,
    });
    logRequest(`GET /api/audio/chapter/${reciterId}/${chapterId}`, source, Date.now() - t0);
  } catch (err) {
    console.error(`GET /api/audio/chapter/${reciterId}/${chapterId} gagal:`, err.message);
    res.status(500).json({ error: "Gagal ambil audio surat" });
  }
});

// ============================ LOKASI ============================
// Rate limit untuk semua endpoint /api/lokasi/*
app.use("/api/lokasi", rateLimitMiddleware);

// Reverse geocoding: koordinat -> nama kota, provinsi, zona waktu
app.get("/api/lokasi/reverse", async (req, res) => {
  const { lat, lon } = req.query;

  // Validasi input
  const latNum = parseFloat(lat);
  const lonNum = parseFloat(lon);
  if (isNaN(latNum) || isNaN(lonNum)) {
    return res.status(400).json({ error: "lat dan lon harus berupa angka" });
  }
  if (latNum < -90 || latNum > 90) {
    return res.status(400).json({ error: "lat harus antara -90 dan 90" });
  }
  if (lonNum < -180 || lonNum > 180) {
    return res.status(400).json({ error: "lon harus antara -180 dan 180" });
  }

  const t0 = Date.now();
  try {
    const { value, source } = await geocoding.reverseGeocode(latNum, lonNum);
    // Hapus raw dari respons agar tidak membocorkan data mentah
    const response = { ...value, raw: undefined };
    sendJson(res, response, {
      etag: cache.computeEtag(response),
      warn: source === "stale" ? "stale" : undefined,
    });
    logRequest("GET /api/lokasi/reverse", source, Date.now() - t0);
  } catch (err) {
    console.error("GET /api/lokasi/reverse gagal:", err.message);
    res.status(500).json({ error: "Gagal ambil data lokasi" });
  }
});

// Cari kota/kabupaten dari teks
app.get("/api/lokasi/cari", async (req, res) => {
  const { q } = req.query;

  // Validasi input
  if (!q || typeof q !== "string" || q.trim().length < 2) {
    return res.status(400).json({ error: "q minimal 2 karakter" });
  }

  const t0 = Date.now();
  try {
    const { value, source } = await geocoding.searchCity(q.trim());
    sendJson(res, value, {
      etag: cache.computeEtag(value),
      warn: source === "stale" ? "stale" : undefined,
    });
    logRequest(`GET /api/lokasi/cari?q=${encodeURIComponent(q.trim())}`, source, Date.now() - t0);
  } catch (err) {
    console.error(`GET /api/lokasi/cari gagal:`, err.message);
    res.status(500).json({ error: "Gagal cari lokasi" });
  }
});

// ============================ JADWAL SHALAT ============================
app.get("/api/jadwal-shalat", async (req, res) => {
  const { lat, lon, tanggal, tz } = req.query;

  // Validasi input lat & lon
  const latNum = parseFloat(lat);
  const lonNum = parseFloat(lon);
  if (isNaN(latNum) || isNaN(lonNum)) {
    return res.status(400).json({ error: "lat dan lon harus berupa angka" });
  }
  if (latNum < -90 || latNum > 90) {
    return res.status(400).json({ error: "lat harus antara -90 dan 90" });
  }
  if (lonNum < -180 || lonNum > 180) {
    return res.status(400).json({ error: "lon harus antara -180 dan 180" });
  }

  // Zona waktu default Asia/Jakarta jika tidak diisi
  const timezone = tz || "Asia/Jakarta";

  // Tanggal default = hari ini di zona waktu lokasi (YYYY-MM-DD)
  let targetDate = tanggal;
  if (!targetDate || !/^\d{4}-\d{2}-\d{2}$/.test(targetDate)) {
    try {
      const formatter = new Intl.DateTimeFormat("en-CA", {
        timeZone: timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      });
      targetDate = formatter.format(new Date());
    } catch {
      targetDate = new Date().toISOString().split("T")[0];
    }
  }

  const t0 = Date.now();
  try {
    const { value, source } = await jadwal.getJadwalShalat(
      latNum,
      lonNum,
      targetDate,
      timezone
    );
    const etag = cache.computeEtag(value);
    sendJson(res, value, {
      etag,
      notModified: req.headers["if-none-match"] === etag,
      warn: source === "stale" ? "stale" : undefined,
    });
    logRequest("GET /api/jadwal-shalat", source, Date.now() - t0);
  } catch (err) {
    console.error("GET /api/jadwal-shalat gagal:", err.message);
    res.status(500).json({ error: "Gagal ambil jadwal shalat" });
  }
});
// Daftar 30 juz
app.get("/api/juz", (req, res) => {
  const juzList = juzData.map((j) => ({
    id: j.id,
    awal: `Surat ${j.awal.surat}:Ayat ${j.awal.ayat}`,
    akhir: `Surat ${j.akhir.surat}:Ayat ${j.akhir.ayat}`,
  }));
  res.json({ juz: juzList });
});

// Ayat dalam juz tertentu
app.get("/api/juz/:id/ayat", async (req, res) => {
  const { id } = req.params;
  const juzId = parseInt(id, 10);

  // Validasi: id harus 1-30
  if (isNaN(juzId) || juzId < 1 || juzId > 30) {
    return res.status(400).json({ error: "Juz harus antara 1 dan 30" });
  }

  const t0 = Date.now();
  const key = `juz:${juzId}`;
  const juzInfo = juzData.find((j) => j.id === juzId);

  try {
    const { value, source } = await cache.fetchCached(
      key,
      cache.TTL.juz,
      async () => {
        // Ambil ayat dari Quran Foundation berdasarkan rentang juz
        // Format respons sama dengan /api/surah/:id/ayat
        const allVerses = [];

        // Helper untuk mengambil ayat dari surat tertentu
        const fetchVerses = async (chapterId, startVerse = 1, endVerse = null) => {
          const upstreamPath =
            `/verses/by_chapter/${encodeURIComponent(chapterId)}` +
            `?language=id&words=true&word_fields=text_uthmani&fields=text_uthmani&translations=33&per_page=300`;

          const data = await qfFetchJsonUpstream(upstreamPath, "default", `ayat surah ${chapterId}`);

          // Petakan words seperti di /api/surah/:id/ayat
          if (data.verses) {
            for (const v of data.verses) {
              if (Array.isArray(v.words)) {
                v.words = v.words.map((w) => ({
                  position: w.position,
                  text: w.text_uthmani ?? w.text ?? "",
                  type: w.char_type_name ?? "word",
                }));
              }
            }
          }

          return data.verses || [];
        };

        // Jika awal dan akhir di surat yang sama
        if (juzInfo.awal.surat === juzInfo.akhir.surat) {
          const verses = await fetchVerses(juzInfo.awal.surat);
          const filtered = verses.filter(
            (v) => v.verse_number >= juzInfo.awal.ayat && v.verse_number <= juzInfo.akhir.ayat
          );
          allVerses.push(...filtered);
        } else {
          // Ambil dari surat pertama (mulai dari ayat awal juz)
          const firstVerses = await fetchVerses(juzInfo.awal.surat);
          const firstFiltered = firstVerses.filter((v) => v.verse_number >= juzInfo.awal.ayat);
          allVerses.push(...firstFiltered);

          // Ambil surat-surat di tengah (seluruh surat)
          for (let surah = juzInfo.awal.surat + 1; surah < juzInfo.akhir.surat; surah++) {
            const middleVerses = await fetchVerses(surah);
            allVerses.push(...middleVerses);
          }

          // Ambil dari surat terakhir (sampai ayat akhir juz)
          const lastVerses = await fetchVerses(juzInfo.akhir.surat);
          const lastFiltered = lastVerses.filter((v) => v.verse_number <= juzInfo.akhir.ayat);
          allVerses.push(...lastFiltered);
        }

        return {
          juz: juzId,
          verses: allVerses,
          total: allVerses.length,
        };
      },
      `juz ${juzId}`
    );

    const etag = cache.computeEtag(value);
    sendJson(res, value, {
      etag,
      notModified: req.headers["if-none-match"] === etag,
      warn: source === "stale" ? "stale" : undefined,
    });
    logRequest(`GET /api/juz/${juzId}/ayat`, source, Date.now() - t0);
  } catch (err) {
    console.error(`GET /api/juz/${juzId}/ayat gagal:`, err.message);
    res.status(500).json({ error: "Gagal ambil ayat juz" });
  }
});

// ============================ TOKO ============================
app.get("/api/toko/kategori", (req, res) => {
  const t0 = Date.now();
  try {
    const kategori = toko.sanitizeKategori(toko.kategoriList());
    const etag = cache.computeEtag(kategori);
    sendJson(res, { kategori }, { etag, notModified: req.headers["if-none-match"] === etag });
    logRequest("GET /api/toko/kategori", "cache", Date.now() - t0);
  } catch (err) {
    console.error("GET /api/toko/kategori gagal:", err.message);
    res.status(500).json({ error: "Gagal ambil data toko" });
  }
});

app.get("/api/toko/kategori/:slug/produk", (req, res) => {
  const { slug } = req.params;
  const t0 = Date.now();
  try {
    const all = toko.produkBySlug(slug);
    const produk = all.map(toko.sanitizeProduk);
    if (produk.length === 0) {
      return res.status(404).json({ error: "Kategori atau produk tidak ditemukan" });
    }
    const etag = cache.computeEtag(produk);
    sendJson(res, { slug, produk }, { etag, notModified: req.headers["if-none-match"] === etag });
    logRequest(`GET /api/toko/kategori/${slug}/produk`, "cache", Date.now() - t0);
  } catch (err) {
    console.error(`GET /api/toko/kategori/${slug}/produk gagal:`, err.message);
    res.status(500).json({ error: "Gagal ambil produk" });
  }
});

app.get("/api/toko/produk/:id", (req, res) => {
  const { id } = req.params;
  const t0 = Date.now();
  try {
    const produk = toko.sanitizeProduk(toko.produkById(id));
    if (!produk) {
      return res.status(404).json({ error: "Produk tidak ditemukan" });
    }
    const etag = cache.computeEtag(produk);
    sendJson(res, { produk }, { etag, notModified: req.headers["if-none-match"] === etag });
    logRequest(`GET /api/toko/produk/${id}`, "cache", Date.now() - t0);
  } catch (err) {
    console.error(`GET /api/toko/produk/${id} gagal:`, err.message);
    res.status(500).json({ error: "Gagal ambil produk" });
  }
});

// ============================ STARTUP ============================
// muat cache disk ke memori, lalu pemanasan latar belakang (non-blocking)
cache.loadFromDisk();
app.listen(process.env.PORT || 3000, () => {
  const port = process.env.PORT || 3000;
  console.log(`Server jalan di http://localhost:${port}`);
  // pemanasan: surat + qari di latar belakang
  const warm = async (key, ttl, fn, label) => {
    try {
      const { source } = await cache.fetchCached(key, ttl, fn, label);
      logRequest(`warmup ${label}`, source, 0);
    } catch (e) {
      console.error(`warmup ${label} gagal:`, e.message);
    }
  };
  warm("surah", cache.TTL.surah, () =>
    qfFetchJsonUpstream("/chapters?language=id", "default", "surat"), "surah");
  warm("reciters", cache.TTL.reciters, () =>
    qfFetchJsonUpstream("/resources/chapter_reciters", "content.audio.read", "daftar qari"), "reciters");
});
