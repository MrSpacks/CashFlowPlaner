import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Выписки PDF и фото чеков идут через server actions — поднимаем лимит размера.
  experimental: { serverActions: { bodySizeLimit: "8mb" } },
  // pdf.js из unpdf не нужно пересобирать — пусть грузится как есть.
  serverExternalPackages: ["unpdf"],
  async headers() {
    return [
      {
        source: "/sw.js",
        headers: [
          { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
          { key: "Service-Worker-Allowed", value: "/" },
        ],
      },
    ];
  },
};

export default nextConfig;
