"use client";

import { signIn } from "next-auth/react";

export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  // invalid_grant: refresh token Google kedaluwarsa/dicabut (app status "Testing" = hangus tiap 7 hari).
  const expired = /invalid_grant|belum terhubung/i.test(error.message ?? "");
  // Token tanpa izin Classroom/Drive (kotak centang di layar izin Google tidak dicentang).
  const noScope = /insufficient authentication scopes/i.test(error.message ?? "");
  // Drizzle membungkus semua error DB jadi "Failed query: <SQL>"; penyebab aslinya (biasanya
  // koneksi internet putus) tidak ikut terkirim ke browser, jadi tampilkan pesan yang bisa ditindaklanjuti.
  const dbError = !expired && /^Failed query:/.test(error.message ?? "");
  return (
    <div className="card">
      <h1>
        {expired
          ? "Sesi Google kedaluwarsa"
          : noScope
            ? "Izin Google belum lengkap"
            : dbError
              ? "Gagal menghubungi database"
              : "Terjadi kesalahan"}
      </h1>
      <div className="alert alert-err">
        {expired
          ? "Izin akses Google Classroom sudah kedaluwarsa. Masuk lagi dengan Google untuk memperbaruinya."
          : noScope
            ? "Akun Google belum memberi izin Classroom/Drive. Masuk lagi dan centang semua kotak izin di layar persetujuan Google."
          : dbError
            ? "Database tidak bisa dihubungi. Biasanya karena koneksi internet putus sebentar — cek koneksi, lalu klik Coba lagi."
            : error.message || "Kesalahan tidak diketahui."}
      </div>
      {dbError && (
        <details className="mb-4 text-[12px] text-muted">
          <summary className="cursor-pointer">Detail teknis</summary>
          <pre className="mt-2 whitespace-pre-wrap break-all">{error.message}</pre>
        </details>
      )}
      {!expired && !noScope && !dbError && (
        <p className="mb-4 text-[13px] text-muted">
          Jika pesan menyebut izin/scope Google, keluar lalu masuk lagi dengan Google agar izin Classroom diberikan.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {(expired || noScope) && (
          <button className="btn btn-primary" onClick={() => signIn("google", { callbackUrl: window.location.href })}>
            Masuk lagi dengan Google
          </button>
        )}
        <button className="btn" onClick={reset}>Coba lagi</button>
      </div>
    </div>
  );
}
