import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";
import test from "node:test";
import { PlannerConflict } from "@studio/infrastructure";
import { writes } from "./writes.ts";

// Starts writes that end only when told to.
function setup() {
	const tracked = writes();
	const start = (command: string, name: string) => {
		let save = () => {};
		let fail = () => {};
		const work = new Promise<string>((resolve, reject) => {
			save = () => resolve(name);
			fail = () => reject(Error(name));
		});
		const outcome = tracked.run(command, () => work).catch((e) => e.message);
		return { name, outcome, save, fail };
	};
	const ask = (command: string) => {
		const question = { answered: false, answer: Promise.resolve() };
		question.answer = tracked.finish(command).then(() => {
			question.answered = true;
		});
		return question;
	};
	return { tracked, start, ask };
}
const orders = [
	[0, 1, 2],
	[0, 2, 1],
	[1, 0, 2],
	[1, 2, 0],
	[2, 0, 1],
	[2, 1, 0],
];

test("A command settles after its last copy, whatever the order", async () => {
	// Each bit decides whether one copy is saved or fails.
	for (const order of orders)
		for (let saved = 0; saved < 8; saved++)
			// The question comes before, between or after the first two endings.
			for (let asked = 0; asked < 3; asked++) {
				const { tracked, start, ask } = setup();
				const copies = ["a", "b", "c"].map((name) => start("x", name));
				let question: ReturnType<typeof ask> | undefined;
				for (const [step, index] of order.entries()) {
					if (step === asked) question = ask("x");
					// Nothing here does I/O, so one turn runs everything that can run.
					await turn();
					assert.ok(!question?.answered, `${order} ${saved} ${asked}`);
					const copy = copies[index];
					if (saved & (1 << index)) copy.save();
					else copy.fail();
					// Every copy reports its own result.
					assert.equal(await copy.outcome, copy.name);
				}
				await question?.answer;
				await assert.rejects(
					tracked.run("x", () => assert.fail("Started after settling")),
					PlannerConflict,
				);
			}
});

test("A copy sent after the question is refused while others run", async () => {
	const { tracked, start, ask } = setup();
	const first = start("x", "a");
	const question = ask("x");
	await assert.rejects(
		tracked.run("x", () => assert.fail("Started after the question")),
		PlannerConflict,
	);
	await turn();
	assert.equal(question.answered, false);
	first.save();
	await question.answer;
});

test("Commands are tracked separately", async () => {
	const { start, ask } = setup();
	const x = start("x", "x");
	const y = start("y", "y");
	const question = ask("x");
	y.save();
	assert.equal(await y.outcome, "y");
	await turn();
	assert.equal(question.answered, false);
	const other = start("y", "again");
	x.fail();
	await question.answer;
	other.save();
	assert.equal(await other.outcome, "again");
});
