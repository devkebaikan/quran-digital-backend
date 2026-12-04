// Helper toko dengan cache singkat agar perubahan file ikut terbaca
const fs = require("fs");
const path = require("path");

const FILE = path.join(__dirname, "data", "toko.json");
const CACHE_TTL_MS = 30 * 1000; // 30 detik

let cacheData = null;
let cacheTime = 0;

function getTokoData() {
  const now = Date.now();
  if (cacheData && now - cacheTime < CACHE_TTL_MS) {
    return cacheData;
  }

  let raw;
  try {
    raw = fs.readFileSync(FILE, "utf8");
  } catch (err) {
    // Jika file tidak ada, tetap kembalikan cache lama atau kosong
    if (cacheData) return cacheData;
    return { kategori: [], produk: [] };
  }

  try {
    const parsed = JSON.parse(raw);
    cacheData = {
      kategori: Array.isArray(parsed.kategori) ? parsed.kategori : [],
      produk: Array.isArray(parsed.produk) ? parsed.produk : [],
    };
    cacheTime = now;
    return cacheData;
  } catch (err) {
    // Jika JSON rusak, kembalikan cache lama atau kosong
    if (cacheData) return cacheData;
    return { kategori: [], produk: [] };
  }
}

function kategoriList() {
  return getTokoData().kategori;
}

function produkBySlug(slug) {
  const { produk } = getTokoData();
  return produk.filter((p) => p.kategori === slug);
}

function produkById(id) {
  const { produk } = getTokoData();
  return produk.find((p) => p.id === id);
}

// Hanya izinkan link yang diawali http:// atau https://
function isSafeLink(link) {
  return typeof link === "string" && (/^http:\/\/|^https:\/\//.test(link));
}

function sanitizeProduk(produk) {
  if (!produk) return null;
  const p = { ...produk };
  if (!isSafeLink(p.link)) {
    delete p.link;
  }
  return p;
}

function sanitizeKategori(kategori) {
  return kategori.map((k) => ({ ...k }));
}

module.exports = {
  kategoriList,
  produkBySlug,
  produkById,
  sanitizeProduk,
  sanitizeKategori,
  isSafeLink,
};
