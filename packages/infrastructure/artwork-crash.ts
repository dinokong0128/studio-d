import { artwork } from "./artwork.ts";
import { scopedSetup } from "./scoped-role.ts";
const { scope, schema, root, stop } = JSON.parse(process.argv[2]);
const worker = await artwork(
	{ scope, setup: scopedSetup(schema), root },
	{
		async checkpoint(phase) {
			if (phase === stop) process.kill(process.pid, "SIGKILL");
		},
	},
);
await worker.next();
throw Error("Expected process death");
