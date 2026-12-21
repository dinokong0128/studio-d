import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";

const rootEnv = new URL("../../.env", import.meta.url);
if (existsSync(rootEnv)) loadEnvFile(rootEnv);

export default {};
