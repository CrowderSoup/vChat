// Incremental SHA-256 for streaming release bytes in the Worker (never buffering the whole file).
const K = new Uint32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
	0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
	0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
	0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
	0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
	0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const ror = (x, n) => (x >>> n) | (x << (32 - n));
const hex = (n) => (n >>> 0).toString(16).padStart(8, "0");

export class Sha256 {
	constructor() {
		this.h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
		this.buf = new Uint8Array(64);
		this.bufLen = 0;
		this.total = 0;
		this.w = new Uint32Array(64);
	}
	#block(b, off) {
		const w = this.w, h = this.h;
		for (let i = 0; i < 16; i++) w[i] = (b[off + i * 4] << 24) | (b[off + i * 4 + 1] << 16) | (b[off + i * 4 + 2] << 8) | b[off + i * 4 + 3];
		for (let i = 16; i < 64; i++) {
			const s0 = ror(w[i - 15], 7) ^ ror(w[i - 15], 18) ^ (w[i - 15] >>> 3);
			const s1 = ror(w[i - 2], 17) ^ ror(w[i - 2], 19) ^ (w[i - 2] >>> 10);
			w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
		}
		let [a, b0, c, d, e, f, g, hh] = h;
		for (let i = 0; i < 64; i++) {
			const S1 = ror(e, 6) ^ ror(e, 11) ^ ror(e, 25);
			const ch = (e & f) ^ (~e & g);
			const t1 = (hh + S1 + ch + K[i] + w[i]) >>> 0;
			const S0 = ror(a, 2) ^ ror(a, 13) ^ ror(a, 22);
			const maj = (a & b0) ^ (a & c) ^ (b0 & c);
			const t2 = (S0 + maj) >>> 0;
			hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b0; b0 = a; a = (t1 + t2) >>> 0;
		}
		h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + b0) >>> 0; h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + d) >>> 0;
		h[4] = (h[4] + e) >>> 0; h[5] = (h[5] + f) >>> 0; h[6] = (h[6] + g) >>> 0; h[7] = (h[7] + hh) >>> 0;
	}
	update(bytes) {
		bytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
		this.total += bytes.length;
		let at = 0;
		if (this.bufLen > 0) {
			const need = Math.min(64 - this.bufLen, bytes.length);
			this.buf.set(bytes.subarray(0, need), this.bufLen);
			this.bufLen += need;
			at += need;
			if (this.bufLen === 64) { this.#block(this.buf, 0); this.bufLen = 0; }
		}
		while (at + 64 <= bytes.length) { this.#block(bytes, at); at += 64; }
		if (at < bytes.length) { this.buf.set(bytes.subarray(at), 0); this.bufLen = bytes.length - at; }
		return this;
	}
	digestHex() {
		const bitsHi = Math.floor(this.total / 0x20000000) >>> 0;
		const bitsLo = (this.total << 3) >>> 0;
		const padLen = this.bufLen < 56 ? 56 - this.bufLen : 120 - this.bufLen;
		const pad = new Uint8Array(padLen + 8);
		pad[0] = 0x80;
		pad[padLen] = bitsHi >>> 24; pad[padLen + 1] = bitsHi >>> 16; pad[padLen + 2] = bitsHi >>> 8; pad[padLen + 3] = bitsHi;
		pad[padLen + 4] = bitsLo >>> 24; pad[padLen + 5] = bitsLo >>> 16; pad[padLen + 6] = bitsLo >>> 8; pad[padLen + 7] = bitsLo;
		this.update(pad);
		// update() counted padding in total, but the length field was captured before it.
		let out = "";
		for (let i = 0; i < 8; i++) out += hex(this.h[i]);
		return out;
	}
}

export async function streamSha256(stream) {
	const reader = stream.getReader();
	const h = new Sha256();
	let size = 0;
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		h.update(value);
	}
	return { sha256: h.digestHex(), size };
}
