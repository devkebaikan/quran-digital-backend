// Jadwal Shalat menggunakan API Aladhan (method 20 - Kemenag RI)
const cache = require("./cache");
const dns = require("dns");
const https = require("https");

function fetchAladhan(url, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    // Parse URL
    const parsedUrl = new URL(url);
    const hostname = parsedUrl.hostname;
    const path = parsedUrl.pathname + parsedUrl.search;

    // Resolve IPv4 secara eksplisit untuk menghindari ENETUNREACH / ETIMEDOUT IPv6
    dns.lookup(hostname, { family: 4 }, (err, address) => {
      if (err) {
        return reject(new Error(`DNS lookup gagal: ${err.message}`));
      }

      const options = {
        hostname: address,
        path: path,
        headers: {
          Host: hostname,
          "User-Agent": "QuranBackend/1.0",
        },
        timeout: timeoutMs,
      };

      const req = https.get(options, (res) => {
        let data = "";
        res.on("data", (chunk) => {
          data += chunk;
        });
        res.on("end", () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(new Error(`Aladhan HTTP ${res.statusCode}: ${data.slice(0, 200)}`));
          }
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(new Error(`Gagal parse JSON Aladhan: ${e.message}`));
          }
        });
      });

      req.on("timeout", () => {
        req.destroy();
        reject(new Error("Timeout upstream Aladhan"));
      });

      req.on("error", (e) => {
        reject(new Error(`Request Aladhan gagal: ${e.message}`));
      });
    });
  });
}

async function getJadwalShalat(lat, lon, tanggal, tz) {
  // Bulatkan lat dan lon ke 2 desimal
  const latRounded = parseFloat(lat).toFixed(2);
  const lonRounded = parseFloat(lon).toFixed(2);

  const key = `jadwal:${latRounded}:${lonRounded}:${tanggal}`;
  const label = `jadwal shalat ${latRounded},${lonRounded} tgl ${tanggal}`;

  const fetchFn = async () => {
    const [year, month, day] = tanggal.split("-");
    const aladhanDate = `${day}-${month}-${year}`;

    const url = `https://api.aladhan.com/v1/timings/${aladhanDate}?latitude=${lat}&longitude=${lon}&method=20&timezonestring=${encodeURIComponent(tz)}`;
    const json = await fetchAladhan(url);

    const data = json.data || {};
    const timings = data.timings || {};
    const hijri = data.date?.hijri || {};

    const cleanTime = (timeStr) => {
      if (!timeStr) return "";
      return timeStr.split(" ")[0];
    };

    return {
      tanggal,
      zonaWaktu: tz,
      lokasi: { lat: parseFloat(latRounded), lon: parseFloat(lonRounded) },
      jadwal: {
        subuh: cleanTime(timings.Fajr),
        terbit: cleanTime(timings.Sunrise),
        dzuhur: cleanTime(timings.Dhuhr),
        ashar: cleanTime(timings.Asr),
        maghrib: cleanTime(timings.Maghrib),
        isya: cleanTime(timings.Isha),
      },
      hijriah: {
        tanggal: hijri.date || "",
        bulan: hijri.month?.en || "",
        bulanAr: hijri.month?.ar || "",
        tahun: hijri.year || "",
        hari: hijri.weekday?.en || "",
      },
    };
  };

  return cache.fetchCached(key, cache.TTL.jadwalShalat, fetchFn, label);
}

module.exports = {
  getJadwalShalat,
};
