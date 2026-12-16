import express from "express";

const app = express();
app.use(express.json({ limit: "1mb" }));

const API_KEY = process.env.ALFA_API_KEY || "";
const USER_AGENT = process.env.ALFA_USER_AGENT ||
  "Mozilla/5.0 (Linux; Android 11; Mobile) AppleWebKit/537.36 Chrome/114.0.0.0 Mobile Safari/537.36";

const ALFA_HEADERS = {
  "Api-Key": API_KEY,
  "x-api-key": API_KEY,
  "App-Name": "CEXP-CLOUD",
  "Platform": "ANDROID",
  "User-Agent": USER_AGENT,
  "Accept": "text/html,application/json,*/*"
};

const mutasiCache = new Map();

function cleanText(value = "") {
  return String(value)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function numberValue(value) {
  const normalized = String(value ?? "").replace(/,/g, "").replace(/[^\d.-]/g, "");
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : 0;
}

function getTbody(html) {
  const match = html.match(/<table[^>]*class=["'][^"']*datatable[^"']*["'][^>]*>[\s\S]*?<tbody[^>]*>([\s\S]*?)<\/tbody>/i);
  return match?.[1] || "";
}

function parseCells(row) {
  return [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map(m => cleanText(m[1]));
}

async function alfaFetch(url) {
  if (!API_KEY) {
    const error = new Error("ALFA_API_KEY belum diatur di Environment Variables Vercel.");
    error.status = 500;
    throw error;
  }
  const response = await fetch(url, { headers: ALFA_HEADERS });
  if (!response.ok) {
    const error = new Error(`Server sumber mengembalikan HTTP ${response.status}.`);
    error.status = response.status;
    throw error;
  }
  return response.text();
}

async function fetchMutasiData(storeId, dateSo, plu, stockFisik = 0) {
  const key = `${storeId}_${dateSo}_${plu}`;
  if (mutasiCache.has(key)) return mutasiCache.get(key);

  const url = new URL("https://app.alfastore.co.id/prd/api/rpt/laporan/laporan_posisi_mutasi_per_plu");
  url.searchParams.set("storeId", storeId);
  url.searchParams.set("periode1", dateSo);
  url.searchParams.set("periode2", dateSo);
  url.searchParams.set("plu", plu);

  try {
    const html = await alfaFetch(url);
    const tbody = getTbody(html);
    const rows = [...tbody.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)];

    for (const row of rows) {
      const cells = parseCells(row[1]);
      if (cells.length >= 10 && cells[1] === plu) {
        const saldoAwal = numberValue(cells[3]);
        const receipt = numberValue(cells[4]);
        const retur = numberValue(cells[5]);
        const sales = numberValue(cells[6]);
        const koreksi = numberValue(cells[7]);
        const saldo = numberValue(cells[8]);
        const selisih = numberValue(cells[9]);

        // Perlu divalidasi terhadap definisi stok OH resmi pada laporan sumber.
        const stockOh = koreksi !== 0 ? saldo - koreksi : saldo;
        const result = {
          plu, tgl: cells[0], namaProduct: cells[2],
          saldoAwal, receipt, return: retur, sales, koreksi, saldo, selisih,
          stockOh,
          plusMinus: stockFisik - stockOh,
          found: true
        };
        mutasiCache.set(key, result);
        return result;
      }
    }
    return { plu, stockOh: null, plusMinus: null, found: false };
  } catch (error) {
    return { plu, stockOh: null, plusMinus: null, found: false, error: error.message };
  }
}

async function runConcurrent(items, limit, fn) {
  const output = new Array(items.length);
  let index = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = index++;
      output[current] = await fn(items[current]);
    }
  });
  await Promise.all(workers);
  return output;
}

app.get("/api/health", (_req, res) => {
  res.json({ status: "ok", service: "SO Selisih Finder", time: new Date().toISOString() });
});

app.get("/api/prosentase-so", async (req, res) => {
  try {
    const storeId = String(req.query.storeId || "").trim().toUpperCase();
    const dateSo = String(req.query.dateSo || "").trim();
    if (!/^[A-Z0-9]{2,12}$/.test(storeId) || !/^\d{4}-\d{2}-\d{2}$/.test(dateSo)) {
      return res.status(400).json({ error: "Isi kode toko dan tanggal SO dengan format yang benar." });
    }

    const url = new URL("https://app.alfastore.co.id/prd/api/rpt/laporan_so/prosentase_so");
    url.searchParams.set("storeId", storeId);
    url.searchParams.set("dateSo", dateSo);
    const html = await alfaFetch(url);

    const matchText = (pattern) => {
      const m = html.match(pattern);
      return m ? cleanText(m[1]) : "";
    };

    const items = [];
    const tbody = getTbody(html);
    const rows = [...tbody.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)];

    for (const row of rows) {
      if (/TOTAL|border-top:\s*1px solid black/i.test(row[1])) continue;
      const cells = parseCells(row[1]);
      if (cells.length >= 8) {
        items.push({
          no: items.length + 1,
          plu: cells[0],
          namaBarang: cells[1],
          conv1: cells[2],
          conv2: cells[3],
          subdept: cells[4],
          rack: cells[5],
          stockFisik: numberValue(cells[6]),
          selisihRupiah: numberValue(cells[7]),
          stockOhToko: null,
          plusMinus: null,
          hasMutasi: false
        });
      }
    }

    const needMutasi = items.filter(item => item.selisihRupiah !== 0);
    await runConcurrent(needMutasi, 6, async item => {
      const detail = await fetchMutasiData(storeId, dateSo, item.plu, item.stockFisik);
      if (detail.found) {
        item.stockOhToko = detail.stockOh;
        item.plusMinus = detail.plusMinus;
        item.hasMutasi = true;
        item.mutasiDetail = detail;
      }
    });

    const minusItems = items.filter(item => item.hasMutasi && item.plusMinus < 0);
    const totalItemSo = Number(matchText(/Total Item SO<\/td>\s*<td[^>]*>[:\s]*<\/td>\s*<td[^>]*>(.*?)<\/td>/i)) || items.length;
    const totalItemSelisih = Number(matchText(/Total Item Selisih<\/td>\s*<td[^>]*>[:\s]*<\/td>\s*<td[^>]*>(.*?)<\/td>/i)) || items.filter(i => i.selisihRupiah !== 0).length;

    res.json({
      storeId,
      storeName: matchText(/Toko<\/td>\s*<td[^>]*>:<\/td>\s*<td[^>]*>(.*?)<\/td>/i),
      tanggalSo: matchText(/Tanggal SO<\/td>\s*<td[^>]*>:<\/td>\s*<td[^>]*>(.*?)<\/td>/i) || dateSo,
      jenisSo: matchText(/Jenis SO<\/td>\s*<td[^>]*>:<\/td>\s*<td[^>]*>(.*?)<\/td>/i),
      totalItemSo,
      totalItemSelisih,
      totalBarangMinusTerdeteksi: minusItems.length,
      items,
      minusItems,
      catatan: "Barang tanpa data mutasi tidak dihitung sebagai minus terverifikasi."
    });
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message || "Terjadi kesalahan server." });
  }
});

app.get("/api/mutasi-plu", async (req, res) => {
  try {
    const storeId = String(req.query.storeId || "").trim().toUpperCase();
    const dateSo = String(req.query.dateSo || "").trim();
    const plu = String(req.query.plu || "").trim();
    const stockFisik = numberValue(req.query.stockFisik);
    if (!storeId || !dateSo || !plu) {
      return res.status(400).json({ error: "storeId, dateSo, dan plu wajib diisi." });
    }
    res.json(await fetchMutasiData(storeId, dateSo, plu, stockFisik));
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message });
  }
});

export default app;
