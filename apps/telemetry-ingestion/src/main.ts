import { createSyntheticService } from "./synthetic-cloud.js";

// Cloud Run ingress authenticates the synthetic tester. Never log a request,
// response, provider failure, identity or configuration value.
try {
  const { server, disable } = createSyntheticService(process.env);
  const stop = () => {
    disable();
    server.close();
    server.closeAllConnections();
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  server.on("error", () => {
    process.exitCode = 1;
    stop();
  });
  server.listen(Number(process.env.PORT ?? 8080), "0.0.0.0");
} catch {
  process.exitCode = 1;
}
