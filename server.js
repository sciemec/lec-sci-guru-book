// server.js - Groq-powered Sci-Guru Tutor + WhatsApp + basic security

const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
require("dotenv").config();

const app = express();
const PORT = process.env.PORT || 3000;

// ===== Security config from .env =====
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || ""; // e.g. https://lec-sci-guru.onrender.com
const APP_CLIENT_TOKEN = process.env.APP_CLIENT_TOKEN || ""; // shared with frontend

// ===== Load LEC AI Brain =====
let lecBrain = "";
const brainPath = path.join(__dirname, "LEC_AI_Brain.txt");

try {
  lecBrain = fs.readFileSync(brainPath, "utf8");
  console.log("✓ LEC AI Brain loaded successfully");
} catch (err) {
  console.error("⚠ Could not load LEC_AI_Brain.txt:", err.message);
  lecBrain = "";
}

// ===== Middleware =====

// CORS: only allow your own frontend origin (if configured)
app.use(
  cors({
    origin: function (origin, callback) {
      // Allow non-browser tools (no origin)
      if (!origin) return callback(null, true);

      if (!ALLOWED_ORIGIN) {
        // In dev mode, if ALLOWED_ORIGIN is empty, allow all
        return callback(null, true);
      }

      if (origin === ALLOWED_ORIGIN) {
        return callback(null, true);
      }

      console.warn("Blocked CORS origin:", origin);
      return callback(new Error("Not allowed by CORS"));
    },
  })
);

app.use(express.json({ limit: "4mb" }));
app.use(express.static(__dirname)); // serve index.html, css, etc.

// ===== Simple in-memory rate limiter (per IP) =====
const rateMap = new Map();
function rateLimit(maxRequests = 60, windowMs = 60_000) {
  return (req, res, next) => {
    const ip =
      req.headers["x-forwarded-for"] ||
      req.connection.remoteAddress ||
      "unknown";
    const now = Date.now();

    let entry = rateMap.get(ip);
    if (!entry || now - entry.start > windowMs) {
      entry = { start: now, count: 0 };
    }

    entry.count += 1;
    rateMap.set(ip, entry);

    if (entry.count > maxRequests) {
      console.warn("Rate limit exceeded for IP:", ip);
      return res
        .status(429)
        .json({ error: "Too many requests, please slow down." });
    }

    next();
  };
}

// ===== Check client token for web /ask calls =====
function checkClientToken(req, res, next) {
  if (!APP_CLIENT_TOKEN) {
    // If not set, do not enforce (dev mode)
    return next();
  }
  const token = req.headers["x-app-token"];
  if (!token || token !== APP_CLIENT_TOKEN) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

// ===== Helper: build system prompt =====
function buildSystemPrompt() {
  return `
You are the LEC Biotec Sci-Guru AI Tutor for Zimbabwean high school students (Forms 1–4).
You explain Combined Science topics in clear, simple language.
You:
- Use Zimbabwean rural & urban examples (mines, farms, boreholes, markets).
- Link each topic to scientific careers in Zimbabwe.
- Give safe experiment instructions using real or improvised materials.

Here is your textbook knowledge (Form 1–4):

${lecBrain}

Rules:
- If the learner chooses Shona or Ndebele, reply mainly in that language.
- Keep explanations correct for the form level selected.
- Always be friendly, simple and encouraging.
`;
}

// ===== Groq Chat API Helper =====
async function callGroqChat(messages) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    throw new Error("GROQ_API_KEY missing in .env");
  }

  const response = await fetch(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "llama-3.3-70b-versatile",
        messages,
        temperature: 0.4,
        max_tokens: 600,
      }),
    }
  );

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Groq API error ${response.status}: ${text}`);
  }

  const data = await response.json();
  return data.choices?.[0]?.message?.content || "[No answer]";
}

// ===== Web Tutor /ask endpoint =====
app.post("/ask", rateLimit(50, 60_000), checkClientToken, async (req, res) => {
  try {
    const { question, topic, form, mode, lang } = req.body;

    if (!question || !question.trim()) {
      return res.status(400).json({ error: "Question required" });
    }

    const formLabel = form ? `Form ${form}` : "Form 1";

    let languageInstruction = "Answer in clear English.";
    if (lang === "SN") {
      languageInstruction = "Answer mainly in Shona.";
    } else if (lang === "NDE") {
      languageInstruction = "Answer mainly in IsiNdebele.";
    }

    const userPrompt = `
Form: ${formLabel}
Topic: ${topic || "(not given)"}
Mode: ${mode || "Explain concept"}
Language: ${lang || "EN"}

Student question: "${question}"
`;

    const messages = [
      { role: "system", content: buildSystemPrompt() },
      { role: "system", content: languageInstruction },
      { role: "user", content: userPrompt },
    ];

    const answer = await callGroqChat(messages);
    res.json({ answer });
  } catch (err) {
    console.error("Error in /ask:", err);
    res.status(500).json({ error: err.message });
  }
});

// ===== WhatsApp Cloud API helpers =====
async function sendWhatsAppText(to, text) {
  const token = process.env.META_WHATSAPP_TOKEN;
  const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;

  if (!token || !phoneId) {
    console.error(
      "Missing META_WHATSAPP_TOKEN or WHATSAPP_PHONE_NUMBER_ID in .env"
    );
    return;
  }

  const url = `https://graph.facebook.com/v21.0/${phoneId}/messages`;

  const body = {
    messaging_product: "whatsapp",
    to,
    type: "text",
    text: { body: text },
  };

  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const txt = await response.text();
    console.error("WhatsApp send error:", response.status, txt);
  }
}

// ===== WhatsApp webhook verification (GET) =====
app.get("/whatsapp-webhook", (req, res) => {
  const verifyToken = process.env.META_VERIFY_TOKEN;

  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token === verifyToken) {
    console.log("✓ WhatsApp webhook verified");
    return res.status(200).send(challenge);
  }

  return res.sendStatus(403);
});

// ===== WhatsApp webhook receiver (POST) =====
app.post("/whatsapp-webhook", rateLimit(200, 60_000), async (req, res) => {
  try {
    const body = req.body;

    // Webhook must respond quickly to Meta
    res.sendStatus(200);

    if (!body.object || !body.entry) return;

    const entry = body.entry[0];
    if (!entry.changes || !entry.changes[0].value.messages) return;

    const value = entry.changes[0].value;
    const message = value.messages[0];

    if (!message || message.type !== "text") return;

    const from = message.from;
    const text = message.text.body || "";

    console.log("📲 WhatsApp message from", from, ":", text);

    const messages = [
      { role: "system", content: buildSystemPrompt() },
      {
        role: "user",
        content: `
WhatsApp learner phone: ${from}
Message: "${text}"

Give a short, clear explanation suitable for WhatsApp chat.
If the question looks like Form 1–4 Combined Science, answer at the correct level.
        `,
      },
    ];

    const answer = await callGroqChat(messages);
    await sendWhatsAppText(from, answer);
  } catch (err) {
    console.error("Error in /whatsapp-webhook:", err);
  }
});

// ===== Root route =====
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// ===== Start server =====
app.listen(PORT, () => {
  console.log("=====================================");
  console.log("🚀 LEC Biotec Sci-Guru (Groq) Server Running (secured)");
  console.log(`🌐 http://localhost:${PORT}`);
  console.log("=====================================");
});