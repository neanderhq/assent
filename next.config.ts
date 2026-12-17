import type { NextConfig } from "next";

const config: NextConfig = {
  output: "standalone",
  devIndicators: { position: "bottom-right" },
  poweredByHeader: false,
  outputFileTracingIncludes: { "/api/app/**": ["./server/fonts/**"] },
  serverExternalPackages: ["pdfkit","pg","firebase-admin","@google-cloud/storage","@aws-sdk/client-sesv2","@aws-sdk/client-scheduler"],
  async headers() {
    return [{ source: "/:path*", headers: [
      {key:"Referrer-Policy",value:"no-referrer"},
      {key:"X-Content-Type-Options",value:"nosniff"},
      {key:"Permissions-Policy",value:"camera=(), microphone=(), geolocation=()"},
    ]}];
  },
};

export default config;
