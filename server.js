// Запуск бота як звичайного сервера (для Render, Railway, VPS).
// Приймає запити від Telegram і передає їх коду бота з api/webhook.js.
const http = require("http");
const handler = require("./api/webhook.js");

const PORT = Number(process.env.PORT) || 3000;
const MAX_BODY = 5 * 1024 * 1024;

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");

    // Перевірка, що сервер живий (також «будить» його після сну)
    if (url.pathname === "/healthz" || url.pathname === "/") {
      res.statusCode = 200;
      return res.end("OK");
    }
    if (url.pathname !== "/api/webhook") {
      res.statusCode = 404;
      return res.end("Not found");
    }

    // Робимо запит схожим на той, який очікує код бота
    req.query = Object.fromEntries(url.searchParams);
    res.status = (code) => {
      res.statusCode = code;
      return res;
    };
    res.send = (body) => {
      res.end(typeof body === "string" ? body : JSON.stringify(body));
      return res;
    };

    if (req.method === "POST") {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY) {
          res.statusCode = 413;
          return res.end("Too large");
        }
        chunks.push(chunk);
      }
      try {
        req.body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      } catch (e) {
        res.statusCode = 400;
        return res.end("Bad JSON");
      }
    }

    await handler(req, res);
    if (!res.writableEnded) res.end("OK");
  } catch (e) {
    console.error("server error:", e);
    if (!res.writableEnded) {
      res.statusCode = 200; // щоб Telegram не повторював запит нескінченно
      res.end("OK");
    }
  }
});

server.listen(PORT, () => console.log(`Bot server listening on ${PORT}`));

// Перед вимкненням (оновлення чи перезапуск) даємо дійти до кінця поточним запитам
process.on("SIGTERM", () => {
  console.log("SIGTERM: finishing current requests");
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 25000).unref();
});
