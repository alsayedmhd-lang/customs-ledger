import path from "path";
import dotenv from "dotenv";

const runtimeScriptDir = path.dirname(process.argv[1] || process.cwd());

dotenv.config({
  path: path.resolve(runtimeScriptDir, "../.env"),
});

async function start() {
  const { getJwtSecret } = await import("./utils/jwt-secret");
  getJwtSecret();
  const { default: app } = await import("./app");
  const { seedAdminUser } = await import("./seed-admin");

  let cancelledTrashTimer: ReturnType<typeof setInterval> | undefined;
  const port = Number(process.env["PORT"] || 3000);

  if (Number.isNaN(port) || port <= 0) {
    console.error(`❌ Invalid PORT value: "${process.env["PORT"]}"`);
    process.exit(1);
  }

  const server = app.listen(port, "0.0.0.0", async () => {
    console.log("🚀 Server is officially live!");
    console.log(`🌍 Access it at: http://0.0.0.0:${port}`);
    console.log(`📡 Listening on port: ${port}`);
    if (app.locals.browserFrontendReady) {
      console.log(`Ledger in browser: http://127.0.0.1:${port}/ledger/`);
    }
    if (process.env.LEDGER_BROWSER_FRONTEND_DIR && !app.locals.browserFrontendReady) {
      console.warn("Ledger browser UI was not found. Build the desktop frontend first.");
    }

    if (
      process.env.DB_PROVIDER === "sqlite" &&
      process.env.APP_DATA_ROOT?.trim()
    ) {
      const dataRoot = process.env.APP_DATA_ROOT.trim();

      void import("./utils/backfill-invoice-attachment-hashes")
        .then(({ backfillInvoiceAttachmentHashes }) =>
          backfillInvoiceAttachmentHashes(dataRoot)
        )
        .catch((error) => {
          console.error(
            "[ATTACHMENT_HASH_BACKFILL] Background task failed:",
            error
          );
        });
    }

    if (process.env.DB_PROVIDER === "sqlite") {
      try {
        const { startCancelledDocumentTrash } = await import("./utils/cancelled-document-trash");
        cancelledTrashTimer = startCancelledDocumentTrash();
      } catch (error) {
        console.error("[CANCELLED_TRASH] Startup failed", error);
      }
    }

    try {
      console.log("⏳ Starting admin seeding...");
      await seedAdminUser();
      console.log("✅ Admin user seeding completed.");
    } catch (error) {
      console.error("❌ Seeding failed:", error);
    }
  });

  server.on("close", () => {
    if (cancelledTrashTimer) clearInterval(cancelledTrashTimer);
    console.error("❌ Server closed unexpectedly");
  });

  server.on("error", (error) => {
    console.error("❌ Server error:", error);
  });
}

start().catch((error) => {
  console.error("❌ Server failed to start:", error);
  process.exit(1);
});
