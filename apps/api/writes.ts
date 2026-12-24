import { PlannerConflict } from "@studio/infrastructure";

// Tracks the writes of this API process, so that a client that lost a response
// can learn when that write has ended. Nothing here is stored: a write that
// outlives the process is covered by the project lock in planning.settle.
export function writes() {
	const running = new Map<string, Promise<unknown>>();
	const refused = new Set<string>();
	return {
		async run<T>(command: string | undefined, work: () => Promise<T>) {
			if (!command) return work();
			if (refused.has(command)) throw new PlannerConflict();
			const result = work();
			const ended = Promise.allSettled([running.get(command), result]);
			running.set(command, ended);
			try {
				return await result;
			} finally {
				if (running.get(command) === ended) running.delete(command);
			}
		},
		// Afterwards this command is not running here and can never start.
		async finish(command: string) {
			refused.add(command);
			await running.get(command);
		},
	};
}
