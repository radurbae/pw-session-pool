// Re-encrypts everything that still uses a previous vault key. Run it after changing
// VAULT_MASTER_KEY. Safe to run while the API and workers are up, and safe to repeat.
import { CryptoVault, createLogger, loadCoreConfig, SqliteProfileStore } from "@pw-session-pool/core";

const logger = createLogger({ bindings: { service: "rotate-keys" } });
try {
  const config = loadCoreConfig();
  const store = new SqliteProfileStore({ path: config.databasePath, vault: new CryptoVault(config.vault) });
  try {
    const { proxies, states } = await store.rotateEncryption();
    logger.info("Everything is encrypted with the current key now", { keyId: config.vault.keyId, proxies, states });
  } finally {
    await store.close();
  }
} catch (error) {
  logger.error("Key rotation failed, keep the previous keys configured", { error });
  process.exitCode = 1;
}
