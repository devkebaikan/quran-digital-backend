// Geocoding untuk /api/lokasi/*
// Menggunakan Nominatim OpenStreetMap dengan header User-Agent jelas
// dan mematuhi batas 1 request/detik.

const cache = require("./cache");

// User-Agent jelas untuk patuhi syarat Nominatim
const USER_AGENT = "QuranBackend/1.0 (geocoding untuk aplikasi Al-Quran)";

// Batas 1 request/detik (1000ms)
const RATE_LIMIT_MS = 1000;
let lastRequestTime = 0;

async function waitRateLimit() {
  const now = Date.now();
  const elapsed = now - lastRequestTime;
  if (elapsed < RATE_LIMIT_MS) {
    const wait = RATE_LIMIT_MS - elapsed;
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
  lastRequestTime = Date.now();
}

// Timeout 8 detik untuk fetch upstream
async function fetchWithTimeout(url, options, timeoutMs = 8000) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeoutId);
  }
}

// Reverse geocoding: koordinat -> nama kota, provinsi, zona waktu
async function reverseGeocode(lat, lon) {
  const key = `lokasi:reverse:${lat}:${lon}`;
  const label = `reverse ${lat},${lon}`;

  const fetchFn = async () => {
    await waitRateLimit();
    const url = `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lon}&format=json&accept-language=id`;
    const res = await fetchWithTimeout(url, {
      headers: { "User-Agent": USER_AGENT },
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Nominatim HTTP ${res.status}: ${body.slice(0, 200)}`);
    }

    const data = await res.json();

    // Ekstrak nama kota/kabupaten, provinsi, zona waktu
    const address = data.address || {};
    // Nominatim bisa memberikan city, town, village, atau kabupaten
    let city = address.city || address.town || address.village || address.county || "";
    // Untuk Indonesia, biasanya di kabupaten atau kota
    if (!city && address.state) {
      city = address.state;
    }

    const province = address.state || "";

    // Zona waktu IANA - gunakan data dari Nominatim atau default
    // Nominatim tidak menyediakan timezone, tapi bisa diestimasi dari koordinat
    // Untuk Indonesia, kita bisa pakai Asia/Jakarta, Asia/Makassar, Asia/Jayapura
    let timezone = "Asia/Jakarta";
    if (lat !== undefined && lon !== undefined) {
      // Estimasi zona waktu berdasarkan koordinat
      // Indonesia punya 3 zona: WIB (W 95-105), WITA (E 105-120), WIT (E 120-141)
      if (lon >= 120 && lon < 131) {
        timezone = "Asia/Makassar";
      } else if (lon >= 131) {
        timezone = "Asia/Jayapura";
      }
    }

    // Tanggal dan waktu di zona tersebut
    const now = new Date();
    const timeInZone = new Intl.DateTimeFormat("id-ID", {
      timeZone: timezone,
      dateStyle: "medium",
      timeStyle: "medium",
    }).format(now);

    return {
      lat: parseFloat(lat),
      lon: parseFloat(lon),
      city: city || "Tidak diketahui",
      province: province || "Tidak diketahui",
      timezone,
      date: timeInZone,
      raw: data, // simpan data mentah untuk debugging
    };
  };

  return cache.fetchCached(key, cache.TTL.lokasi, fetchFn, label);
}

// Cari kota/kabupaten dari teks
async function searchCity(q) {
  const key = `lokasi:cari:${encodeURIComponent(q)}`;
  const label = `cari ${q}`;

  const fetchFn = async () => {
    await waitRateLimit();
    const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(q)}&format=json&limit=8&accept-language=id`;
    const res = await fetchWithTimeout(url, {
      headers: { "User-Agent": USER_AGENT },
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Nominatim HTTP ${res.status}: ${body.slice(0, 200)}`);
    }

    const data = await res.json();

    // Ambil maksimal 8 hasil, ekstrak nama, provinsi, lat, lon
    const results = (Array.isArray(data) ? data : []).slice(0, 8).map((item) => {
      const address = item.address || {};
      const city =
        address.city ||
        address.town ||
        address.village ||
        address.county ||
        item.name ||
        "Tidak diketahui";
      const province = address.state || "";

      // Zona waktu
      let timezone = "Asia/Jakarta";
      const lat = parseFloat(item.lat);
      const lon = parseFloat(item.lon);
      if (!isNaN(lon)) {
        if (lon >= 120 && lon < 131) {
          timezone = "Asia/Makassar";
        } else if (lon >= 131) {
          timezone = "Asia/Jayapura";
        }
      }

      return {
        name: city,
        province,
        lat,
        lon,
        timezone,
        displayName: item.display_name || "",
      };
    });

    return results;
  };

  return cache.fetchCached(key, cache.TTL.lokasi, fetchFn, label);
}

module.exports = {
  reverseGeocode,
  searchCity,
};
