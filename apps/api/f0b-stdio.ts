import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { fixture } from "./f0b-store.ts";

const file = process.argv[2];
if (!file || !isAbsolute(file))
	throw Error("Expected an absolute F0b fixture database path");
process.umask(0o077);
const execute = promisify(execFile);
async function confirm() {
	if (process.platform !== "darwin") return false;
	try {
		const { stdout } = await execute(
			"/usr/bin/osascript",
			[
				"-e",
				`display dialog "Approve Tideglass Observatory, chapter 3, manuscript revision 3 and create one simulated planning run? No images, spending or publication." with title "Studio-D • Synthetic F0b test" buttons {"Cancel", "Approve simulation"} default button "Cancel" cancel button "Cancel" giving up after 45`,
				"-e",
				"return button returned of result",
			],
			{ timeout: 50000 },
		);
		return stdout.trim() === "Approve simulation";
	} catch {
		return false;
	}
}
const { server, close } = fixture(file, confirm);
server.server.onclose = close;
await server.connect(new StdioServerTransport());
