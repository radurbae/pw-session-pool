// Removes ./dist of the package whose build script is running, so files deleted
// from src never linger in a published build.
import { rmSync } from "node:fs";
import { resolve } from "node:path";

rmSync(resolve(process.cwd(), "dist"), { recursive: true, force: true });
