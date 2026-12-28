import { neon, neonConfig } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-http";
import * as schema from "./schema";

// Gangguan jaringan sesaat (DNS gagal, timeout saat konek) bikin seluruh halaman error.
// Ulangi hanya untuk kegagalan di tahap koneksi: request belum sampai ke server,
// jadi aman diulang tanpa risiko query tulis jalan dua kali.
const RETRYABLE = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT"]);
const DELAYS_MS = [400, 1200];

neonConfig.fetchFunction = async (input: RequestInfo | URL, init?: RequestInit) => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetch(input, init);
    } catch (e) {
      const code = (e as { cause?: { code?: string } })?.cause?.code;
      if (attempt >= DELAYS_MS.length || !code || !RETRYABLE.has(code)) throw e;
      await new Promise((r) => setTimeout(r, DELAYS_MS[attempt]));
    }
  }
};

export const db = drizzle(neon(process.env.DATABASE_URL!), { schema });
export { schema };
