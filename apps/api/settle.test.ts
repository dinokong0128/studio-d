import assert from "node:assert/strict";
import { randomUUID as uuid } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { client, PlannerConflict } from "@studio/infrastructure";
import { createProject } from "../../packages/infrastructure/local-project.ts";
import { planning } from "./planning.ts";
import { server } from "./server.ts";
import { writes } from "./writes.ts";

function deferred() {
	let resolve = () => {};
	let reject = (_: Error) => {};
	const promise = new Promise<void>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
}

test("Settling a write proves that it ended and cannot start later", async (t) => {
	const temp = await mkdtemp(join(tmpdir(), "studio-settle-"));
	const root = join(temp, "project");
	const store = await createProject(root, { name: "Settle" });
	const grant = {
		scope: store.scope,
		continuity: store.continuity,
		board: "main",
		setup: store.setup,
		active: () => true,
		confirm: async () => true,
		authorRoot: root,
	};
	// Pauses writes sent with the "gated" token before they take any lock.
	const gates: {
		reached: ReturnType<typeof deferred>;
		go: ReturnType<typeof deferred>;
	}[] = [];
	const opened: (() => void)[] = [];
	const gated = {
		...grant,
		source: "local" as const,
		setup: async (tx: Parameters<typeof store.setup>[0]) => {
			const gate = gates.shift();
			gate?.reached.resolve();
			await gate?.go.promise;
			await store.setup(tx);
		},
	};
	const start = () =>
		server(
			async () => {},
			new Map([
				["author", { ...grant, source: "local" as const }],
				["gated", gated],
				["stdio", { ...grant, source: "stdio" as const }],
			]),
		);
	const app = await start();
	t.after(async () => {
		try {
			// A failed test may leave writes paused, and closing waits for them.
			for (const release of opened) release();
			await app.close();
			assert.match(store.schema, /^domain_[a-f0-9]{32}$/);
			await client`drop schema ${client(store.schema)} cascade`;
			await client`drop role ${client(store.schema)}`;
		} finally {
			await client.end();
			await rm(temp, { recursive: true, force: true });
		}
	});
	const project = store.scope.project;
	const post = (action: string, payload: object, token = "author", to = app) =>
		to.inject({
			method: "POST",
			url: `/planner/${action}`,
			headers: { authorization: `Bearer ${token}` },
			payload: { project, ...payload },
		});
	const create = (command: string, unit = uuid(), to = app, token = "author") =>
		post(
			"edit",
			{
				command,
				change: {
					kind: "create",
					unit,
					title: "Tide",
					synopsis: "",
					text: "Dawn",
					day: 0,
				},
			},
			token,
			to,
		);
	const settle = (command: string, token?: string, to = app) =>
		post("settle", { command }, token, to);
	const units = async () => {
		const [row] =
			await client`select count(*)::int n from ${client(store.schema)}.story_unit`;
		return row.n;
	};
	// Holds the project row and reports which sessions wait for it.
	async function hold() {
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let ended: Promise<unknown> = Promise.resolve();
		const holder = await new Promise<number>((resolve, reject) => {
			ended = client.begin(async (tx) => {
				const [{ pid }] = await tx`select pg_backend_pid() pid`;
				await tx`select id from ${tx(store.schema)}.project for update`;
				resolve(pid);
				await gate;
			});
			ended.catch(reject);
		});
		return {
			async waiter() {
				for (const end = Date.now() + 2500; Date.now() < end; await delay(5)) {
					const [row] =
						await client`select pid from pg_stat_activity where ${holder}::int=any(pg_blocking_pids(pid))`;
					if (row) return Number(row.pid);
				}
				throw Error("Nothing waits for the project row");
			},
			async release() {
				release();
				await ended;
			},
		};
	}
	// Records the order in which responses arrive.
	const order: string[] = [];
	const track = async <T>(name: string, work: PromiseLike<T>) => {
		const result = await work;
		order.push(name);
		return result;
	};

	await t.test("it answers after a pending save commits", async () => {
		const held = await hold();
		try {
			const command = uuid();
			const write = track("write", create(command));
			await held.waiter();
			const question = track("settle", settle(command));
			// A size check stays free to answer, which is why it proves nothing.
			assert.equal((await track("size", post("backup", {}))).statusCode, 200);
			assert.deepEqual(order, ["size"]);
			assert.equal(await units(), 0);
			await held.release();
			assert.equal((await question).statusCode, 200);
			assert.equal(await units(), 1);
			assert.equal((await write).statusCode, 200);
			assert.deepEqual(order, ["size", "write", "settle"]);
		} finally {
			await held.release();
		}
	});

	await t.test("it answers after a pending save rolls back", async () => {
		const held = await hold();
		try {
			const command = uuid();
			const write = create(command);
			const pid = await held.waiter();
			const question = settle(command);
			await client`select pg_cancel_backend(${pid}::int)`;
			assert.equal((await write).statusCode, 500);
			await held.release();
			assert.equal((await question).statusCode, 200);
			assert.equal(await units(), 1);
		} finally {
			await held.release();
		}
	});

	await t.test(
		"a write that arrives after its question is refused",
		async () => {
			const command = uuid();
			assert.equal((await settle(command)).statusCode, 200);
			assert.equal((await create(command)).statusCode, 409);
			assert.equal(await units(), 1);
			assert.equal((await create(uuid())).statusCode, 200);
			assert.equal(await units(), 2);
		},
	);

	await t.test(
		"a new process waits for a transaction it never saw",
		async () => {
			// Stands in for a commit that outlived the process which sent it.
			const held = await hold();
			const next = await start();
			try {
				let answered = false;
				const question = settle(uuid(), "author", next).then((r) => {
					answered = true;
					return r;
				});
				await held.waiter();
				assert.equal(answered, false);
				await held.release();
				assert.equal((await question).statusCode, 200);
			} finally {
				await held.release();
				await next.close();
			}
		},
	);

	await t.test(
		"it waits for a write that has not reached the lock",
		async () => {
			// The project row is free, so only this process knows about the write.
			const tracked = writes();
			const command = uuid();
			let finish = () => {};
			const write = tracked.run(
				command,
				() =>
					new Promise<void>((resolve) => {
						finish = resolve;
					}),
			);
			let answered = false;
			const question = planning({ ...grant, source: "local" }, project)
				.settle(() => tracked.finish(command))
				.then(() => {
					answered = true;
				});
			// Another settled write shows that the lock was free all along.
			assert.equal((await settle(uuid())).statusCode, 200);
			assert.equal(answered, false);
			finish();
			await Promise.all([write, question]);
			await assert.rejects(
				tracked.run(command, async () => {}),
				PlannerConflict,
			);
		},
	);

	// Sends a write and returns once it is admitted and paused before the lock.
	async function pause<T>(send: () => PromiseLike<T>) {
		const gate = { reached: deferred(), go: deferred() };
		gates.push(gate);
		opened.push(gate.go.resolve);
		const response = Promise.resolve(send());
		await gate.reached.promise;
		return {
			response,
			release: () => gate.go.resolve(),
			fail: () => gate.go.reject(Error("Injected setup failure")),
		};
	}
	// Asks about a command and records how many chapters existed at the answer.
	function ask(command: string) {
		const question = {
			at: null as number | null,
			answer: settle(command).then(async (r) => {
				question.at = await units();
				return r.statusCode;
			}),
			// Later questions about other commands are answered in the meantime.
			async waiting() {
				for (let i = 0; i < 5; i++)
					assert.equal((await settle(uuid())).statusCode, 200);
				assert.equal(question.at, null, "Settled while a write was running");
			},
		};
		return question;
	}
	const paused = (command: string, unit = uuid()) =>
		pause(() => create(command, unit, app, "gated"));

	await t.test(
		"a failed duplicate does not settle a paused original",
		async () => {
			const before = await units();
			const command = uuid();
			const unit = uuid();
			const original = await paused(command, unit);
			const duplicate = await paused(command, unit);
			duplicate.fail();
			assert.equal((await duplicate.response).statusCode, 500);
			const question = ask(command);
			await question.waiting();
			assert.equal(await units(), before);
			original.release();
			assert.equal((await original.response).statusCode, 200);
			assert.equal(await question.answer, 200);
			assert.equal(question.at, before + 1);
			assert.equal((await create(command)).statusCode, 409);
			assert.equal(await units(), before + 1);
		},
	);

	await t.test(
		"a saved duplicate does not settle a paused original",
		async () => {
			const before = await units();
			const command = uuid();
			const unit = uuid();
			const original = await paused(command, unit);
			assert.equal((await create(command, unit)).statusCode, 200);
			const question = ask(command);
			await question.waiting();
			original.release();
			// Both really ran, and the second one found the chapter already there.
			assert.equal((await original.response).statusCode, 409);
			assert.equal(await question.answer, 200);
			assert.equal(await units(), before + 1);
		},
	);

	await t.test(
		"a failed original does not settle a paused duplicate",
		async () => {
			const before = await units();
			const command = uuid();
			const unit = uuid();
			const original = await paused(command, unit);
			const duplicate = await paused(command, unit);
			original.fail();
			assert.equal((await original.response).statusCode, 500);
			const question = ask(command);
			await question.waiting();
			duplicate.release();
			assert.equal((await duplicate.response).statusCode, 200);
			assert.equal(await question.answer, 200);
			assert.equal(question.at, before + 1);
		},
	);

	await t.test("one command is tracked in any letter case", async () => {
		const command = uuid();
		const original = await paused(command.toUpperCase());
		const question = ask(command);
		await question.waiting();
		original.release();
		assert.equal((await original.response).statusCode, 200);
		assert.equal(await question.answer, 200);
		assert.equal((await create(command.toUpperCase())).statusCode, 409);
	});

	await t.test("overlapping copies of a move share one receipt", async () => {
		const page = (await post("read", { axis: "chronology", limit: 10 })).json();
		const command = uuid();
		const body = {
			axis: "chronology",
			list: page.list,
			epoch: page.epoch,
			version: page.version,
			command,
			// Unapproved chapters are listed as gaps, but can be moved.
			unit: page.gaps[0].id,
			before: null,
		};
		const original = await pause(() => post("move", body, "gated"));
		const duplicate = await post("move", body);
		assert.equal(duplicate.statusCode, 200);
		const question = ask(command);
		await question.waiting();
		original.release();
		const replay = await original.response;
		assert.equal(replay.statusCode, 200);
		assert.deepEqual(replay.json(), duplicate.json());
		assert.equal(await question.answer, 200);
		const [row] =
			await client`select count(*)::int n from ${client(store.schema)}.order_change where command_id=${command}`;
		assert.equal(row.n, 1);
	});

	await t.test("only the author of this project can settle", async () => {
		const command = uuid();
		assert.equal((await settle(command, "stdio")).statusCode, 403);
		assert.equal((await settle(command, "unknown")).statusCode, 403);
		const other = await post("settle", { command, project: uuid() });
		assert.equal(other.statusCode, 403);
		// A denied question refuses nothing.
		assert.equal((await create(command)).statusCode, 200);
	});
});
