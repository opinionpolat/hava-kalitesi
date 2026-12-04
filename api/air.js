// Vercel Serverless Function: GET /api/air?source=openmeteo|google
// Sayfanın beklediği biçimde döner: { ilceId: { nowTime, current:{pm25,pm10}, rows:[{time,pm25,pm10}] } }
const DISTRICTS = [
  { id: "bornova", name: "Bornova", lat: 38.4697, lon: 27.2211 },
  { id: "konak", name: "Konak", lat: 38.4189, lon: 27.1287 },
  { id: "karsiyaka", name: "Karşıyaka", lat: 38.4596, lon: 27.115 },
  { id: "buca", name: "Buca", lat: 38.386, lon: 27.175 },
  { id: "cigli", name: "Çiğli", lat: 38.496, lon: 27.064 },
  { id: "gaziemir", name: "Gaziemir", lat: 38.323, lon: 27.133 },
];
const r1 = (v) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 10) / 10 : null);

async function openMeteo() {
  const p = new URLSearchParams({
    latitude: DISTRICTS.map((d) => d.lat).join(","),
    longitude: DISTRICTS.map((d) => d.lon).join(","),
    current: "pm2_5,pm10",
    hourly: "pm2_5,pm10",
    past_days: "1",
    forecast_days: "3",
    timezone: "Europe/Istanbul",
  });
  const res = await fetch("https://air-quality-api.open-meteo.com/v1/air-quality?" + p, {
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Open-Meteo HTTP ${res.status}`);
  let json = await res.json();
  if (!Array.isArray(json)) json = [json];
  if (json.length !== DISTRICTS.length) throw new Error("Open-Meteo eksik yanıt verdi");
  const out = {};
  json.forEach((it, i) => {
    if (!it.hourly || !it.current) throw new Error("Open-Meteo beklenmeyen yanıt biçimi");
    out[DISTRICTS[i].id] = {
      nowTime: it.current.time,
      current: { pm25: r1(it.current.pm2_5), pm10: r1(it.current.pm10) },
      rows: it.hourly.time.map((t, k) => ({ time: t, pm25: it.hourly.pm2_5[k], pm10: it.hourly.pm10[k] })),
    };
  });
  return out;
}

const gLocal = (iso) => new Date(new Date(iso).getTime() + 3 * 3600 * 1000).toISOString().slice(0, 16);
function gPM(list) {
  const o = { pm25: null, pm10: null };
  (list || []).forEach((p) => {
    const v = p.concentration && p.concentration.value;
    if (typeof v !== "number") return;
    if (p.code === "pm25") o.pm25 = r1(v);
    if (p.code === "pm10") o.pm10 = r1(v);
  });
  return o;
}
async function gPost(path, key, body) {
  const res = await fetch(`https://airquality.googleapis.com/v1/${path}?key=${encodeURIComponent(key)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Google HTTP ${res.status}${json.error?.message ? ": " + json.error.message : ""}`);
  return json;
}
async function google(key) {
  const start = new Date();
  start.setMinutes(0, 0, 0);
  start.setHours(start.getHours() + 1);
  const end = new Date(start.getTime() + 71 * 3600 * 1000);
  const extra = ["POLLUTANT_CONCENTRATION"];
  const out = {};
  await Promise.all(
    DISTRICTS.map(async (d) => {
      const location = { latitude: d.lat, longitude: d.lon };
      const [h, f] = await Promise.all([
        gPost("history:lookup", key, { location, hours: 24, pageSize: 24, extraComputations: extra }),
        gPost("forecast:lookup", key, {
          location, period: { startTime: start.toISOString(), endTime: end.toISOString() },
          pageSize: 96, extraComputations: extra,
        }),
      ]);
      const map = new Map();
      (h.hoursInfo || []).forEach((x) => { const t = gLocal(x.dateTime); map.set(t, { time: t, ...gPM(x.pollutants) }); });
      const past = [...map.keys()].sort();
      if (!past.length) throw new Error(`${d.name} için Google verisi boş`);
      const last = map.get(past[past.length - 1]);
      (f.hourlyForecasts || []).forEach((x) => { const t = gLocal(x.dateTime); if (!map.has(t)) map.set(t, { time: t, ...gPM(x.pollutants) }); });
      out[d.id] = {
        nowTime: last.time,
        current: { pm25: last.pm25, pm10: last.pm10 },
        rows: [...map.values()].sort((a, b) => a.time.localeCompare(b.time)),
      };
    })
  );
  return out;
}

module.exports = async (req, res) => {
  try {
    const source = req.query && req.query.source === "google" ? "google" : "openmeteo";
    let data;
    if (source === "google") {
      const key = process.env.GOOGLE_AQ_KEY;
      if (!key) return res.status(501).json({ error: "Sunucuda GOOGLE_AQ_KEY ortam değişkeni tanımlı değil" });
      data = await google(key);
    } else {
      data = await openMeteo();
    }
    // Aynı veriyi 15 dk önbellekle: istek ve Google maliyeti azalır.
    res.setHeader("Cache-Control", "s-maxage=900, stale-while-revalidate=600");
    return res.status(200).json(data);
  } catch (e) {
    return res.status(502).json({ error: String(e.message || e) });
  }
};
