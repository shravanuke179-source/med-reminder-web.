import express from "express";
import { createServer as createViteServer } from "vite";
import path from "path";
import Database from "better-sqlite3";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const db = new Database("health_tracker.db");

// Initialize Database
db.exec(`
  CREATE TABLE IF NOT EXISTS medicines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    dosage TEXT NOT NULL,
    type TEXT NOT NULL,
    time TEXT NOT NULL,
    frequency TEXT NOT NULL,
    status TEXT DEFAULT 'pending',
    last_taken_date TEXT
  );

  CREATE TABLE IF NOT EXISTS health_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    value TEXT NOT NULL,
    unit TEXT NOT NULL,
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS emergency_contacts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    phone TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT
  );

  CREATE TABLE IF NOT EXISTS tokens (
    provider TEXT PRIMARY KEY,
    access_token TEXT,
    refresh_token TEXT,
    expiry_date INTEGER
  );
`);

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json());

  // Serve static files from public directory
  app.use(express.static(path.join(__dirname, "public")));

  // Google Fit OAuth Routes
  app.get("/api/auth/google/url", (req, res) => {
    const rootUrl = "https://accounts.google.com/o/oauth2/v2/auth";
    const options = {
      redirect_uri: `${process.env.APP_URL || 'http://localhost:3000'}/auth/callback`,
      client_id: process.env.GOOGLE_CLIENT_ID!,
      access_type: "offline",
      response_type: "code",
      prompt: "consent",
      scope: [
        "https://www.googleapis.com/auth/fitness.heart_rate.read",
        "https://www.googleapis.com/auth/fitness.activity.read",
        "https://www.googleapis.com/auth/fitness.blood_glucose.read",
        "https://www.googleapis.com/auth/fitness.blood_pressure.read",
        "https://www.googleapis.com/auth/fitness.oxygen_saturation.read",
        "https://www.googleapis.com/auth/fitness.body.read"
      ].join(" "),
    };

    const qs = new URLSearchParams(options);
    res.json({ url: `${rootUrl}?${qs.toString()}` });
  });

  app.get("/auth/callback", async (req, res) => {
    const code = req.query.code as string;
    const url = "https://oauth2.googleapis.com/token";
    
    const values = {
      code,
      client_id: process.env.GOOGLE_CLIENT_ID!,
      client_secret: process.env.GOOGLE_CLIENT_SECRET!,
      redirect_uri: `${process.env.APP_URL || 'http://localhost:3000'}/auth/callback`,
      grant_type: "authorization_code",
    };

    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(values),
      });

      const data = await response.json();
      
      if (data.error) {
        throw new Error(data.error_description || data.error);
      }

      const { access_token, refresh_token, expires_in } = data;
      const expiry_date = Date.now() + expires_in * 1000;

      db.prepare(
        "INSERT OR REPLACE INTO tokens (provider, access_token, refresh_token, expiry_date) VALUES (?, ?, ?, ?)"
      ).run("google", access_token, refresh_token, expiry_date);

      res.send(`
        <html>
          <body>
            <script>
              window.opener.postMessage({ type: 'OAUTH_AUTH_SUCCESS' }, '*');
              window.close();
            </script>
            <p>Authentication successful! You can close this window.</p>
          </body>
        </html>
      `);
    } catch (error) {
      console.error("Google Auth Error:", error);
      res.status(500).send("Authentication failed");
    }
  });

  app.get("/api/watch/data", async (req, res) => {
    const tokenRow = db.prepare("SELECT * FROM tokens WHERE provider = ?").get("google") as any;
    if (!tokenRow) {
      return res.status(401).json({ error: "Not connected to Google Fit" });
    }

    let { access_token, refresh_token, expiry_date } = tokenRow;

    // Refresh token if expired
    if (Date.now() > expiry_date - 60000) {
      const url = "https://oauth2.googleapis.com/token";
      const values = {
        client_id: process.env.GOOGLE_CLIENT_ID!,
        client_secret: process.env.GOOGLE_CLIENT_SECRET!,
        refresh_token,
        grant_type: "refresh_token",
      };

      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(values),
      });

      const data = await response.json();
      access_token = data.access_token;
      expiry_date = Date.now() + data.expires_in * 1000;

      db.prepare(
        "UPDATE tokens SET access_token = ?, expiry_date = ? WHERE provider = ?"
      ).run(access_token, expiry_date, "google");
    }

    // Fetch data from Google Fit
    const endTime = Date.now();
    const startTime = endTime - 24 * 60 * 60 * 1000; // Last 24 hours

    const fetchFitData = async (dataType: string) => {
      const response = await fetch("https://www.googleapis.com/fitness/v1/users/me/dataset:aggregate", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${access_token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          aggregateBy: [{ dataTypeName: dataType }],
          bucketByTime: { durationMillis: 24 * 60 * 60 * 1000 },
          startTimeMillis: startTime,
          endTimeMillis: endTime,
        }),
      });
      return response.json();
    };

    try {
      const [stepsData, heartRateData, spo2Data] = await Promise.all([
        fetchFitData("com.google.step_count.delta"),
        fetchFitData("com.google.heart_rate.bpm"),
        fetchFitData("com.google.oxygen_saturation")
      ]);

      // Extract values (simplified)
      const steps = stepsData.bucket?.[0]?.dataset?.[0]?.point?.[0]?.value?.[0]?.intVal || 0;
      const bpm = heartRateData.bucket?.[0]?.dataset?.[0]?.point?.[0]?.value?.[0]?.fpVal || 0;
      const spo2 = spo2Data.bucket?.[0]?.dataset?.[0]?.point?.[0]?.value?.[0]?.fpVal || 0;

      res.json({
        steps,
        bpm: Math.round(bpm),
        spo2: Math.round(spo2 * 100) / 100,
        connected: true
      });
    } catch (error) {
      console.error("Fetch Fit Data Error:", error);
      res.status(500).json({ error: "Failed to fetch data from Google Fit" });
    }
  });

  app.get("/api/watch/status", (req, res) => {
    const tokenRow = db.prepare("SELECT provider FROM tokens WHERE provider = ?").get("google");
    res.json({ connected: !!tokenRow });
  });

  // API Routes
  app.get("/api/medicines", (req, res) => {
    const meds = db.prepare("SELECT * FROM medicines").all();
    res.json(meds);
  });

  app.post("/api/medicines", (req, res) => {
    const { name, dosage, type, time, frequency } = req.body;
    const info = db.prepare(
      "INSERT INTO medicines (name, dosage, type, time, frequency) VALUES (?, ?, ?, ?, ?)"
    ).run(name, dosage, type, time, frequency);
    res.json({ id: info.lastInsertRowid });
  });

  app.patch("/api/medicines/:id/status", (req, res) => {
    const { id } = req.params;
    const { status, last_taken_date } = req.body;
    db.prepare("UPDATE medicines SET status = ?, last_taken_date = ? WHERE id = ?")
      .run(status, last_taken_date, id);
    res.json({ success: true });
  });

  app.delete("/api/medicines/:id", (req, res) => {
    db.prepare("DELETE FROM medicines WHERE id = ?").run(req.params.id);
    res.json({ success: true });
  });

  app.get("/api/health-records", (req, res) => {
    const records = db.prepare("SELECT * FROM health_records ORDER BY timestamp DESC LIMIT 100").all();
    res.json(records);
  });

  app.post("/api/health-records", (req, res) => {
    const { type, value, unit } = req.body;
    const info = db.prepare(
      "INSERT INTO health_records (type, value, unit) VALUES (?, ?, ?)"
    ).run(type, value, unit);
    res.json({ id: info.lastInsertRowid });
  });

  app.get("/api/emergency-contacts", (req, res) => {
    const contacts = db.prepare("SELECT * FROM emergency_contacts").all();
    res.json(contacts);
  });

  app.post("/api/emergency-contacts", (req, res) => {
    const { name, phone } = req.body;
    const info = db.prepare(
      "INSERT INTO emergency_contacts (name, phone) VALUES (?, ?)"
    ).run(name, phone);
    res.json({ id: info.lastInsertRowid });
  });

  app.delete("/api/emergency-contacts/:id", (req, res) => {
    db.prepare("DELETE FROM emergency_contacts WHERE id = ?").run(req.params.id);
    res.json({ success: true });
  });

  // Vite middleware for development
  const isProd = process.env.NODE_ENV === "production";
  const distPath = path.join(process.cwd(), "dist");
  const fs = await import("fs");

  if (isProd && fs.existsSync(distPath)) {
    console.log("Serving production build from dist/");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      if (req.path.startsWith("/api")) return res.status(404).json({ error: "API not found" });
      res.sendFile(path.join(distPath, "index.html"));
    });
  } else {
    console.log("Starting Vite dev server middleware...");
    const vite = await createViteServer({
      server: { 
        middlewareMode: true,
        host: "0.0.0.0",
        port: 3000
      },
      appType: "spa",
    });
    app.use(vite.middlewares);
    
    // Fallback for SPA routing in dev mode if vite.middlewares doesn't catch it
    app.get("*", (req, res, next) => {
      if (req.path.startsWith("/api")) return next();
      res.sendFile(path.join(process.cwd(), "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
    console.log(`Environment: ${process.env.NODE_ENV || 'development'}`);
  });
}

startServer();
