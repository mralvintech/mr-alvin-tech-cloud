
import express from "express";
import qrcode from "qrcode";
import pkg from "whatsapp-web.js";
import crypto from "node:crypto";

const { Client, LocalAuth } = pkg;
const app = express();

const PORT = process.env.PORT || 3000;
const API_SECRET = process.env.BOT_API_SECRET;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;

if (!API_SECRET || !SUPABASE_URL || !SUPABASE_ANON_KEY) {
  throw new Error("Missing required environment variables");
}

app.use(express.json({ limit: "20kb" }));

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization"
  );
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

const bots = new Map();

async function authenticate(req, res, next) {
  try {
    const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");

    if (!token) {
      return res.status(401).json({ error: "Login required" });
    }

    const response = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${token}`
      }
    });

    if (!response.ok) {
      return res.status(401).json({ error: "Invalid login session" });
    }

    const user = await response.json();
    req.user = user;
    next();
  } catch {
    res.status(503).json({ error: "Authentication service unavailable" });
  }
}

function getBotId(value) {
  return String(value || "").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 60);
}

function getOwnedBot(req, res) {
  const id = getBotId(req.params.id);
  const bot = bots.get(id);

  if (!bot || bot.userId !== req.user.id) {
    res.status(404).json({ error: "Bot not found" });
    return null;
  }

  return bot;
}

function createBot(userId, id) {
  const key = `${userId}_${id}`;
  const existing = bots.get(key);

  if (existing) return existing;

  const bot = {
    id: key,
    userId,
    status: "STARTING",
    qr: null,
    pairingCode: null,
    lastError: null,
    client: null,
    starting: null,
    pairing: false
  };

  bots.set(key, bot);
  return bot;
}

async function startBot(bot) {
  if (bot.client) return bot;
  if (bot.starting) {
    await bot.starting;
    return bot;
  }

  bot.status = "STARTING";
  bot.lastError = null;
  bot.qr = null;
  bot.pairingCode = null;

  const client = new Client({
    authStrategy: new LocalAuth({
      clientId: crypto
        .createHash("sha256")
        .update(bot.id)
        .digest("hex")
        .slice(0, 24),
      dataPath: "./sessions"
    }),
    authTimeoutMs: 180000,
    puppeteer: {
      headless: true,
      protocolTimeout: 180000,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--no-zygote",
        "--disable-extensions"
      ]
    }
  });

  bot.client = client;

  client.on("qr", async qr => {
    try {
      bot.qr = await qrcode.toDataURL(qr);
      bot.pairingCode = null;
      bot.status = "QR_REQUIRED";
    } catch (error) {
      bot.status = "ERROR";
      bot.lastError = error.message;
    }
  });

  client.on("authenticated", () => {
    bot.status = "AUTHENTICATED";
  });

  client.on("ready", () => {
    bot.status = "CONNECTED";
    bot.qr = null;
    bot.pairingCode = null;
    bot.lastError = null;
  });

  client.on("auth_failure", message => {
    bot.status = "AUTH_FAILED";
    bot.lastError = String(message);
  });

  client.on("disconnected", message => {
    bot.status = "DISCONNECTED";
    bot.lastError = String(message);
    bot.qr = null;
    bot.pairingCode = null;
    bot.client = null;
  });

  bot.starting = client.initialize()
    .catch(async error => {
      bot.status = "ERROR";
      bot.lastError = error.message;
      bot.client = null;
      try {
        await client.destroy();
      } catch {}
      throw error;
    })
    .finally(() => {
      bot.starting = null;
    });

  await bot.starting;
  return bot;
}

app.get("/health", (req, res) => {
  res.json({
    online: true,
    service: "MR ALVIN Multi-Bot Runtime"
  });
});

app.use("/api", authenticate);

app.post("/api/bots/:id/start", async (req, res) => {
  const id = getBotId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid bot ID" });

  try {
    const bot = createBot(req.user.id, id);
    await startBot(bot);
    res.json({ status: bot.status, botId: id });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post("/api/bots/:id/pair", async (req, res) => {
  const id = getBotId(req.params.id);
  const phone = String(req.body?.phoneNumber || "").replace(/\D/g, "");

  if (!id || !/^\d{8,15}$/.test(phone)) {
    return res.status(400).json({ error: "Invalid bot ID or phone number" });
  }

  const bot = createBot(req.user.id, id);

  if (bot.pairing) {
    return res.status(409).json({ error: "Pairing already in progress" });
  }

  if (bot.status === "CONNECTED") {
    return res.status(409).json({ error: "Bot already connected" });
  }

  bot.pairing = true;

  try {
    await startBot(bot);

    if (typeof bot.client.requestPairingCode !== "function") {
      throw new Error("Pairing code is not supported by this WhatsApp client version");
    }

    const code = await bot.client.requestPairingCode(phone, true);
    bot.pairingCode = String(code);
    bot.qr = null;
    bot.status = "PAIRING_CODE";

    res.json({ status: bot.status, pairingCode: bot.pairingCode });
  } catch (error) {
    bot.status = "ERROR";
    bot.lastError = error.message;
    res.status(502).json({ error: error.message });
  } finally {
    bot.pairing = false;
  }
});

app.get("/api/bots/:id/status", (req, res) => {
  const bot = getOwnedBot(req, res);
  if (!bot) return;

  res.json({
    status: bot.status,
    lastError: bot.lastError,
    pairingCode: bot.pairingCode
  });
});

app.get("/api/bots/:id/qr", (req, res) => {
  const bot = getOwnedBot(req, res);
  if (!bot) return;

  res.json({ qr: bot.qr });
});

app.post("/api/bots/:id/stop", async (req, res) => {
  const bot = getOwnedBot(req, res);
  if (!bot) return;

  const client = bot.client;
  bot.client = null;
  bot.qr = null;
  bot.pairingCode = null;
  bot.status = "STOPPED";

  if (client) {
    try {
      await client.destroy();
    } catch (error) {
      bot.lastError = error.message;
    }
  }

  res.json({ status: bot.status });
});

app.delete("/api/bots/:id", async (req, res) => {
  const bot = getOwnedBot(req, res);
  if (!bot) return;

  const client = bot.client;
  bots.delete(bot.id);

  if (client) {
    try {
      await client.destroy();
    } catch {}
  }

  res.json({ deleted: true });
});

app.use((error, req, res, next) => {
  console.error(error);
  res.status(500).json({ error: "Internal server error" });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`MR ALVIN Multi-Bot Runtime running on port ${PORT}`);
});
