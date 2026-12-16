
import express from "express";
import qrcode from "qrcode";
import pkg from "whatsapp-web.js";

const { Client, LocalAuth } = pkg;
const app = express();

const PORT = process.env.PORT || 3000;
const API_SECRET = process.env.BOT_API_SECRET;

if (!API_SECRET) {
  throw new Error("BOT_API_SECRET is required");
}

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization"
  );

  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.use(express.json({ limit: "20kb" }));

let client = null;
let status = "STOPPED";
let qrCode = null;
let pairingCode = null;
let lastError = null;
let starting = null;
let pairingRequest = null;
let generation = 0;

function protect(req, res, next) {
  if (req.headers.authorization !== `Bearer ${API_SECRET}`) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  next();
}

function createClient() {
  const currentGeneration = generation;

  status = "STARTING";
  lastError = null;
  qrCode = null;
  pairingCode = null;

  const bot = new Client({
    authStrategy: new LocalAuth({
      clientId: "mr-alvin-bot"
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
        "--disable-extensions",
        "--disable-background-networking"
      ]
    }
  });

  client = bot;

  const isCurrent = () =>
    client === bot && generation === currentGeneration;

  bot.on("qr", async qr => {
    try {
      const image = await qrcode.toDataURL(qr);

      if (!isCurrent()) return;

      qrCode = image;

      if (status !== "PAIRING_CODE") {
        status = "QR_REQUIRED";
      }

      console.log("WhatsApp QR code generated");
    } catch (error) {
      if (!isCurrent()) return;

      status = "ERROR";
      lastError = error.message;

      console.error("QR error:", error.message);
    }
  });

  bot.on("code", code => {
    if (!isCurrent()) return;

    pairingCode = String(code);
    qrCode = null;
    status = "PAIRING_CODE";
    lastError = null;

    console.log("WhatsApp pairing code generated");
  });

  bot.on("authenticated", () => {
    if (!isCurrent()) return;

    status = "AUTHENTICATED";
    console.log("WhatsApp authenticated");
  });

  bot.on("ready", () => {
    if (!isCurrent()) return;

    qrCode = null;
    pairingCode = null;
    status = "CONNECTED";
    lastError = null;

    console.log("WhatsApp connected successfully");
  });

  bot.on("auth_failure", message => {
    if (!isCurrent()) return;

    status = "AUTH_FAILED";
    lastError = String(message);

    console.error("Authentication failed:", message);
  });

  bot.on("disconnected", message => {
    if (!isCurrent()) return;

    status = "DISCONNECTED";
    lastError = String(message);

    client = null;
    qrCode = null;
    pairingCode = null;

    console.log("WhatsApp disconnected:", message);
  });

  const initPromise = Promise.resolve().then(() =>
    bot.initialize()
  );

  starting = initPromise;

  initPromise
    .catch(async error => {
      if (isCurrent()) {
        status = "ERROR";
        lastError = error.stack || error.message;

        console.error("Bot startup error:", error.message);

        bot.emit("runtime_init_error", error);
        client = null;
      }

      try {
        await bot.destroy();
      } catch (destroyError) {
        console.error("Cleanup error:", destroyError.message);
      }
    })
    .finally(() => {
      if (starting === initPromise) {
        starting = null;
      }
    });

  return bot;
}

function withTimeout(promise, timeoutMs, message) {
  let timer;

  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(message));
      }, timeoutMs);
    })
  ]).finally(() => clearTimeout(timer));
}

async function startBot() {
  if (client) return client;

  if (starting) {
    await starting;

    if (client) return client;
  }

  return createClient();
}

async function stopCurrentClient() {
  generation++;

  const oldClient = client;

  client = null;
  qrCode = null;
  pairingCode = null;
  starting = null;
  status = "STOPPED";

  if (oldClient) {
    oldClient.emit("pairing_cancelled");

    try {
      await oldClient.destroy();
    } catch (error) {
      console.error("Bot cleanup error:", error.message);
    }
  }

  console.log("Bot stopped");
}

app.get("/health", (req, res) => {
  res.json({
    online: true,
    service: "MR ALVIN Bot Runtime"
  });
});

app.get("/api/status", protect, (req, res) => {
  res.json({
    status,
    lastError,
    pairingCode
  });
});

app.get("/api/qr", protect, (req, res) => {
  res.json({
    qr: qrCode
  });
});

// Pair WhatsApp using direct pairing-code request
app.post("/api/pair", protect, async (req, res) => {
  if (pairingRequest) {
    return res.status(409).json({
      error: "A pairing request is already running. Please wait."
    });
  }

  const phoneNumber = String(req.body?.phoneNumber || "")
    .replace(/[\s+\-()]/g, "");

  if (!/^\d{8,15}$/.test(phoneNumber)) {
    return res.status(400).json({
      error: "Enter a valid international phone number."
    });
  }

  if (status === "CONNECTED" || status === "AUTHENTICATED") {
    return res.status(409).json({
      error: "WhatsApp is already connected."
    });
  }

  const request = (async () => {
    let bot = null;

    try {
      if (client) {
        await stopCurrentClient();
      }

      bot = createClient();

      const initPromise = starting;

      if (!initPromise) {
        throw new Error("WhatsApp initialization did not start.");
      }

      await withTimeout(
        initPromise,
        180000,
        "WhatsApp initialization timed out."
      );

      if (client !== bot) {
        throw new Error("Pairing session was replaced.");
      }

      if (typeof bot.requestPairingCode !== "function") {
        throw new Error(
          "requestPairingCode is unavailable. Check whatsapp-web.js version."
        );
      }

      console.log("Requesting WhatsApp pairing code...");

      const code = await withTimeout(
        bot.requestPairingCode(phoneNumber, true, 180000),
        90000,
        "WhatsApp pairing code request timed out."
      );

      if (client !== bot) {
        throw new Error("Pairing session was replaced.");
      }

      pairingCode = String(code);
      qrCode = null;
      status = "PAIRING_CODE";
      lastError = null;

      console.log("WhatsApp pairing code generated successfully");

      return {
        status: "PAIRING_CODE",
        pairingCode
      };

    } catch (error) {
      lastError = error.message || "Pairing request failed";

      console.error("Pairing code error:", error.message);

      if (bot && client === bot) {
        try {
          await stopCurrentClient();
        } catch (stopError) {
          console.error("Pairing cleanup error:", stopError.message);
        }
      }

      status = "ERROR";

      return {
        error: lastError,
        status: "ERROR"
      };
    }
  })();

  pairingRequest = request;

  try {
    const result = await request;

    if (result.error) {
      return res.status(502).json(result);
    }

    return res.json(result);

  } finally {
    if (pairingRequest === request) {
      pairingRequest = null;
    }
  }
});

// Start bot using QR mode
app.post("/api/start", protect, async (req, res) => {
  try {
    if (pairingRequest) {
      return res.status(409).json({
        error: "A pairing request is running. Please wait."
      });
    }

    await startBot();

    return res.json({
      message: "Bot starting",
      status
    });

  } catch (error) {
    lastError = error.message;

    return res.status(500).json({
      error: lastError,
      status
    });
  }
});

// Stop bot
app.post("/api/stop", protect, async (req, res) => {
  await stopCurrentClient();

  return res.json({
    status: "STOPPED"
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`MR ALVIN Bot Runtime running on port ${PORT}`);
});

