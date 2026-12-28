require("dotenv").config();
const express = require("express");
const cors = require("cors");
const { vendedoresRouter, categoriasGlobalesRouter } = require('./routes/vendedores');
const { startWhatsApp } = require("./whatsapp/whatsappService");
const app = express();
const PORT = process.env.PORT || 5000;

// Railway pone un proxy delante: así req.ip es la IP real del cliente (la usa el límite de intentos de login)
app.set("trust proxy", 1);
app.disable("x-powered-by");

// ── Cabeceras de seguridad ─────────────────────────────────
app.use((req, res, next) => {
  res.set({
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  });
  next();
});

// ── Middlewares globales ───────────────────────────────────/
app.use(
   cors({
    origin: (origin, callback) => {
      const allowed = [
        process.env.FRONTEND_URL || "https://rifas-jordyn-f.vercel.app",
        "https://www.resuelvetusemana.com",
        "https://resuelvetusemana.com",
        "http://localhost:5000",
        "http://localhost:3000",
        "http://127.0.0.1:5000",
      ];
      // Permite también origen null (archivo local) en desarrollo
      if (!origin || allowed.includes(origin) || process.env.NODE_ENV === "development") {
        callback(null, true);
      } else {
        callback(new Error("CORS no permitido: " + origin));
      }
    },
    credentials: true,
  }),
);
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));

// ── Logger de requests (desarrollo) ───────────────────────
if (process.env.NODE_ENV === "development") {
  app.use((req, res, next) => {
    console.log(
      `[${new Date().toLocaleTimeString()}] ${req.method} ${req.path}`,
    );
    next();
  });
}

// ── Rutas de la API ────────────────────────────────────────
app.use("/api/auth",               require("./routes/auth"));
app.use("/api/rifas",              require("./routes/rifas"));
app.use("/api/numeros",            require("./routes/numeros"));   // numeros.js existente (vender, verificar)
app.use("/api/vendedores",         vendedoresRouter);
app.use("/api/reportes",           require("./routes/reportes"));
app.use("/api/caja",               require("./routes/caja"));
app.use("/api/publico",            require("./routes/Publico"));
app.use("/api/tasas",              require("./routes/tasas"));
app.use("/api/comprobantes",       require("./routes/comprobantes"));
app.use("/api/ticket-design",      require("./routes/ticketDesign"));
app.use("/api/ticket-templates",   require("./routes/ticketTemplates"));
app.use("/api/categorias-globales", categoriasGlobalesRouter);
app.use("api/ticket-templates", require("./routes/ticketTemplates"));
app.use("/api/upload", require("./routes/upload"));
app.use("/api/videos", require("./routes/videos"));   // videos de la publicidad a los vendedores (disco de Railway)
app.use("/api/metodos-pago", require("./routes/metodosPago"));   // cuentas bancarias (las ve el cliente y las usa el bot)
app.use("/api/sitio", require("./routes/sitio"));             // grupo de WhatsApp y top de compradores (página del cliente)
app.use("/api/resultados", require("./routes/resultadosPublicados"));   // imágenes de resultados (página del cliente y grupo)
app.use("/api/ganadores", require("./routes/ganadores"));   // galería de ganadores (pública + configuración)
app.use("/api/baileys", require("./routes/wa-baileys"));
app.use("/api/numero-personal", require("./routes/numeroPersonal"));
app.use("/api/talonarios", require("./routes/talonarios"));
app.use("/api/clientes", require("./routes/clientes"));   // cartera de clientes (difusión por tandas)
app.use("/api/plan", require("./routes/plan"));           // plan contratado: límites de envíos masivos
app.use("/api/wa-chat", require("./routes/wa-chat"));      // panel de chats en tiempo real + bot/IA
app.use("/api/assistant", require("./routes/assistant"));  // asistente de IA por voz del panel (solo el dueño)

// ── WhatsApp Business ──────────────────────────────────────
// IMPORTANTE: el webhook de Meta (GET verificación) debe estar
// ANTES de express.json() o al menos aceptar raw body.
// Como ya tenemos express.json() global arriba, funciona porque
// Meta envía JSON en el POST y text/plain en el GET.
app.use("/api/whatsapp",            require("./routes/wa-webhook"));
app.use("/api/whatsapp/config",     require("./routes/wa-config"));
app.use("/api/whatsapp/media",      require("./routes/wa-media"));
app.use("/api/whatsapp/plantillas", require("./routes/wa-plantillas"));
app.use("/api/whatsapp/flujo",      require("./routes/wa-flujo"));
// ── Health check ───────────────────────────────────────────
app.get("/api/health", (req, res) => {
  res.json({
    status: "ok",
    app: "🎰 RIFAS JORDYN",
    version: "2.0.0",
    timestamp: new Date().toISOString(),
  });
});

// ── Rutas no encontradas ───────────────────────────────────
app.use((req, res) => {
  res
    .status(404)
    .json({ error: `Ruta no encontrada: ${req.method} ${req.path}` });
});

// ── Error global ───────────────────────────────────────────
app.use((err, req, res, next) => {
  console.error("Error no manejado:", err);
  res.status(500).json({ error: "Error interno del servidor" });
});

// ── Iniciar servidor ───────────────────────────────────────
app.listen(PORT, () => {
  // WhatsApp (Baileys) arranca solo con el servidor: si hay sesión guardada
  // se reconecta sin escanear; si no, deja el QR listo en /api/baileys/qr.
  // WA_AUTOSTART=false para no arrancarlo (p. ej. en local y no pelear la sesión).
  const plan = require('./services/plan');
  if (process.env.WA_AUTOSTART !== 'false' && !plan.actual().whatsapp) {
    // El plan no incluye WhatsApp: se desvinculan los dos números y no se conecta nada
    console.log(`🔒 [Plan] ${plan.MENSAJE_BLOQUEO}`);
    (async () => {
      await require('./whatsapp/whatsappService').desvincularPorPlan(plan.MENSAJE_BLOQUEO).catch((e) => console.error('❌ [Plan] WhatsApp:', e.message));
      await require('./whatsapp/numeroPersonal').desvincularPorPlan(plan.MENSAJE_BLOQUEO).catch((e) => console.error('❌ [Plan] Número personal:', e.message));
    })();
  } else if (process.env.WA_AUTOSTART !== 'false') {
    startWhatsApp().catch((err) => console.error('❌ [WhatsApp] No se pudo iniciar:', err.message));
    // El número personal solo se reconecta si ya estaba vinculado
    require('./whatsapp/numeroPersonal').arrancar().catch((err) => console.error('❌ [Número personal] No se pudo iniciar:', err.message));
  }

  console.log("");
  console.log("🎰  ══════════════════════════════════════");
  console.log("🎰       RIFAS JORDYN v2.0 — Backend     ");
  console.log("🎰  ══════════════════════════════════════");
  console.log(`🚀  http://localhost:${PORT}`);
  console.log(`📡  Entorno: ${process.env.NODE_ENV || "development"}`);
  console.log("");
  console.log("📋  Endpoints:");
  console.log(`    POST   /api/auth/login`);
  console.log(`    GET    /api/rifas`);
  console.log(`    GET    /api/numeros/verificar/:numero`);
  console.log(`    POST   /api/numeros/vender`);
  console.log(`    GET    /api/vendedores`);
  console.log(`    GET    /api/vendedores/:id`);
  console.log(`    GET    /api/categorias-globales`);
  console.log(`    POST   /api/categorias-globales`);
  console.log(`    POST   /api/categorias-globales/:id/vendedores/:vid/numeros`);
  console.log(`    POST   /api/categorias-globales/:id/vendedores/:vid/asignar`);
  console.log(`    GET    /api/reportes/dashboard`);
  console.log(`    GET    /api/publico/rifas              (público)`);
  console.log(`    POST   /api/publico/reservar           (público)`);
  console.log(`    GET    /api/whatsapp/webhook          (Meta verificación)`);
  console.log(`    POST   /api/whatsapp/webhook          (Meta mensajes)`);
  console.log(`    GET/POST /api/whatsapp/config         (Credenciales)`);
  console.log(`    GET/POST /api/whatsapp/plantillas     (Plantillas bot)`);
  console.log(`    GET/POST /api/whatsapp/flujo          (Guión bot)`);
  console.log("🎰  ══════════════════════════════════════");
});

module.exports = app;