import { PlannerConflict } from "@studio/infrastructure";

// Tracks the writes of this API process, so that a client that lost a response
// can learn when that write has ended. Nothing here is stored: a write that
// outlives the process is covered by the project lock in planning.settle.
export function writes() {
	const running = new Map<string, Promise<void>>();
	const refused = new Set<string>();
	return {
		async run<T>(command: string | undefined, work: () => Promise<T>) {
			if (!command) return work();
			if (refused.has(command)) throw new PlannerConflict();
			const result = work();
			// Copies of a command may overlap and end in any order, so the newest
			// entry covers all of them and stays until the last one has ended.
			const ended: Promise<void> = Promise.allSettled([
				running.get(command),
				result,
			]).then(() => {
				if (running.get(command) === ended) running.delete(command);
			});
			running.set(command, ended);
			return result;
		},
		// Afterwards this command is not running here and can never start.
		async finish(command: string) {
			refused.add(command);
			await running.get(command);
		},
	};
}
