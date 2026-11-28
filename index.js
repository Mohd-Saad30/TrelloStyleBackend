import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import express from "express";
import { generateBoardSummary } from "./src/services/boardSummaryService.js";

const envPath = fileURLToPath(new URL("./.env", import.meta.url));
dotenv.config({ path: envPath });

const app = express();
const PORT = Number(process.env.PORT) || 5000;
const CLIENT_ORIGINS = new Set((process.env.CLIENT_ORIGIN ||
  "http://localhost:5173,https://trello-style-amber.vercel.app")
  .split(",")
  .map((origin) => origin.trim().replace(/\/+$/, ""))
  .filter(Boolean));

app.use((req, res, next) => {
  const origin = req.headers.origin;
  const isAllowedOrigin =
    origin &&
    (CLIENT_ORIGINS.has(origin) ||
      /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin));

  if (origin) res.vary("Origin");
  if (isAllowedOrigin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Access-Control-Max-Age", "600");
  }
  if (req.method === "OPTIONS") {
    if (origin && !isAllowedOrigin) {
      return res.status(403).json({ error: "Origin is not allowed." });
    }
    return res.sendStatus(204);
  }
  return next();
});

app.use(express.json({ limit: "256kb" }));

// Lightweight per-IP rate limit (25 requests / minute) for AI summary endpoint
const rateWindow = new Map();
function summaryRateLimit(req, res, next) {
  const ip = req.ip || "local";
  const now = Date.now();
  const recent = (rateWindow.get(ip) || []).filter((ts) => now - ts < 60000);
  if (recent.length >= 25) {
    return res
      .status(429)
      .json({ error: "Too many summary requests. Please wait a minute and retry." });
  }
  recent.push(now);
  rateWindow.set(ip, recent);
  return next();
}
app.get("/",(_req,res)=>{
  res.send("Welcome to my  world")
})

app.get("/api/health", (_req, res) => {
  const provider = process.env.GEMINI_API_KEY?.trim()
    ? "gemini"
    : process.env.OPENAI_API_KEY?.trim()
      ? "openai"
      : "local";
  res.json({ ok: true, provider });
});

app.post("/api/boards/summary", summaryRateLimit, async (req, res) => {
  try {
    if (!req.body || !Array.isArray(req.body.lists)) {
      return res
        .status(400)
        .json({ error: "Expected board payload with boardTitle and lists array." });
    }
    const result = await generateBoardSummary(req.body);
    return res.json(result);
  } catch (error) {
    console.error("Board summary failed:", error);
    return res.status(502).json({
      error:
        error instanceof Error
          ? error.message
          : "Failed to generate board summary.",
    });
  }
});

app.use((err, _req, res, _next) => {
  console.error("Unhandled server error:", err);
  res.status(500).json({ error: "Internal server error" });
});

if (!process.env.VERCEL) {
  app.listen(PORT, () => {
    const activeProvider = process.env.GEMINI_API_KEY?.trim()
      ? `gemini (${process.env.GEMINI_MODEL?.trim() || "gemini-3.8-flash"})`
      : process.env.OPENAI_API_KEY?.trim()
        ? `openai (${process.env.OPENAI_MODEL?.trim() || "gpt-4o-mini"})`
        : `local fallback (no API key found in ${envPath})`;
    console.log(`Server listening on http://localhost:${PORT} — AI provider: ${activeProvider}`);
  });
}

export default app;
