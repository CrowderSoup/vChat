// Retry a Worker -> object call when it may have lost its answer, with growing pauses.
// Total wait with the default delays is 950 ms across four attempts (at most about 2 s).
export const RETRY_DELAYS = [100, 250, 600];

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function withRetry(fn, opts = {}) {
	const delays = opts.delays ?? RETRY_DELAYS;
	const sleep = opts.sleep ?? defaultSleep;
	const shouldRetry = opts.shouldRetry ?? (() => false);
	let attempt = 0;
	while (true) {
		try {
			const result = await fn(attempt);
			if (attempt >= delays.length || !shouldRetry(result, attempt)) return result;
			await sleep(delays[attempt]);
			attempt++;
		} catch (error) {
			if (attempt >= delays.length) throw error;
			await sleep(delays[attempt]);
			attempt++;
		}
	}
}
