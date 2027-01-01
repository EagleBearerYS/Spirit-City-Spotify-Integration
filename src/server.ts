import { createBridge } from "./app.js";
import { loadConfig } from "./config.js";

const config = loadConfig();
const app = createBridge(config);
const server = app.listen(config.port, config.host, () => {
  console.log("Spirit Sync bridge listening at http://" + config.host + ":" + config.port);
});

// A launcher-owned bridge should never outlive the process that started it. A standalone
// development server has no owner and remains available until explicitly stopped.
const owner = Number(process.env.SPIRIT_SYNC_OWNER_PID);
if (Number.isSafeInteger(owner) && owner > 0) {
  setInterval(() => {
    try { process.kill(owner, 0); }
    catch {
      server.close();
      server.closeAllConnections();
      process.exit(0);
    }
  }, 1500).unref();
}
