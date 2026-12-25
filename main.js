// Opens the GPU, starts the game and tells it of the input. WebDevice.cs and BrowserPlugin.cs are the other side.
import { instantiate } from "./maverik.mjs";

const canvas = document.getElementById("view"), note = document.getElementById("note");
const say = text => { note.textContent = text; note.hidden = !text; };

const adapter = await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" });
if (!adapter) {
	say("This game uses WebGPU, which is not available here. Try a recent version of Chrome or Edge on a computer.");
	throw new Error("no WebGPU adapter");
}
const wanted = ["maxTextureDimension2D", "maxBufferSize", "maxStorageBufferBindingSize", "maxStorageBuffersPerShaderStage", "maxStorageTexturesPerShaderStage",
	"maxSampledTexturesPerShaderStage", "maxBindingsPerBindGroup", "maxColorAttachmentBytesPerSample", "maxInterStageShaderVariables"];
const device = await adapter.requestDevice({
	requiredFeatures: ["depth-clip-control", "indirect-first-instance"].filter(f => adapter.features.has(f)),
	requiredLimits: Object.fromEntries(wanted.filter(l => adapter.limits[l] !== undefined).map(l => [l, adapter.limits[l]])),
});
let lost, mistakes = [];
device.lost.then(info => { lost = info.message || info.reason; say("The graphics card stopped responding. Reload the page."); });
device.onuncapturederror = e => { if (mistakes.length < 20) mistakes.push(e.error.message); };

const context = canvas.getContext("webgpu");
const format = navigator.gpu.getPreferredCanvasFormat();

// The objects by their numbers. 0 is none, and 1 the canvas in this frame. The commands of a frame name objects that may be let go before it is sent.
const objects = [undefined, undefined], unused = [], leaving = [], shaders = new Map();
const keep = object => {
	const id = unused.pop() ?? objects.length;
	objects[id] = object;
	return id;
};
const forget = () => {
	for (const id of leaving) { objects[id] = undefined; unused.push(id); }
	leaving.length = 0;
};

let app, data;
const memory = () => app.wasm.memory.buffer;

const host = {
	limit: name => Math.min(device.limits[name], 2 ** 30),
	has: feature => device.features.has(feature),
	shader(label, code) {
		let id = shaders.get(code);
		if (!id) shaders.set(code, id = keep(device.createShaderModule({ label, code })));
		return id;
	},
	create(kind, label, of, json) {
		const d = JSON.parse(json);
		if (kind === "View") return keep(objects[of].createView(d));
		if (kind === "BindGroup") {
			const entries = d.map(e => ({ binding: e.binding, resource: e.buffer ? { buffer: objects[e.buffer], offset: e.offset, size: e.size } : objects[e.object] }));
			return keep(device.createBindGroup({ label, layout: objects[of], entries }));
		}
		if (d.groups) {
			d.layout = device.createPipelineLayout({ bindGroupLayouts: d.groups.map(g => objects[g]) });
			for (const stage of [d.vertex, d.fragment, d.compute]) if (stage) stage.module = objects[stage.module];
		}
		d.label = label;
		return keep(device["create" + kind](d));
	},
	free(id) { leaving.push(id); },
	writeBuffer(id, offset, data, size) { device.queue.writeBuffer(objects[id], offset, memory(), data, size); },
	writeTexture(texture, x, y, width, height, data, size, bytesPerRow, z) {
		device.queue.writeTexture({ texture: objects[texture], origin: { x, y, z } }, new Uint8Array(memory(), data, size), { bytesPerRow, rowsPerImage: height }, { width, height });
	},
	submit,
	drop: forget,
	configure(width, height) {
		if (canvas.width !== width || canvas.height !== height || !context.getConfiguration?.()) {
			canvas.width = width;
			canvas.height = height;
			context.configure({ device, format, alphaMode: "opaque" });
		}
		return format === "bgra8unorm";
	},
	acquire() { objects[1] = context.getCurrentTexture().createView(); return 1; },
	mistake() {
		const mistake = mistakes.shift();
		if (mistake) console.error(mistake);
		return mistake;
	},
	lost: () => lost,
	// Without storage, as in some private windows, the settings last until the page is closed.
	data: () => data,
	say,
	load() { try { return localStorage.getItem("maverik"); } catch { return null; } },
	save(settings) { try { localStorage.setItem("maverik", settings); } catch { } },
	lock(isLocked) { wantsLock = isLocked; tries = 0; follow(); },
};

function submit(at, count) {
	const n = new Int32Array(memory(), at, count), u = new Uint32Array(memory(), at, count), f = new Float32Array(memory(), at, count);
	const encoder = device.createCommandEncoder();
	let pass, i = 0;
	while (i < count) {
		switch (n[i++]) {
			case 1: {
				const [target, resolve, second, depth, flags] = n.subarray(i, i + 5);
				const loadOp = flags & 1 ? "load" : "clear", colorAttachments = [];
				if (target) colorAttachments.push({
					view: objects[target], resolveTarget: objects[resolve], loadOp, storeOp: !resolve || flags & 2 ? "store" : "discard",
					clearValue: [f[i + 5], f[i + 6], f[i + 7], f[i + 8]],
				});
				if (second) colorAttachments.push({ view: objects[second], loadOp, storeOp: "store" });
				pass = encoder.beginRenderPass({
					colorAttachments,
					depthStencilAttachment: depth ? { view: objects[depth], depthLoadOp: flags & 4 ? "load" : "clear", depthStoreOp: flags & 8 ? "store" : "discard", depthClearValue: 0 } : undefined,
				});
				i += 9;
				break;
			}
			case 2: pass = encoder.beginComputePass(); break;
			case 3: pass.end(); break;
			case 4:
				encoder.copyTextureToTexture({ texture: objects[n[i]], origin: [n[i + 1], n[i + 2]] }, { texture: objects[n[i + 3]] }, [n[i + 4], n[i + 5]]);
				i += 6;
				break;
			case 5: pass.setPipeline(objects[n[i++]]); break;
			case 6: pass.setBindGroup(n[i], objects[n[i + 1]]); i += 2; break;
			case 7: pass.setBindGroup(n[i], objects[n[i + 1]], u, i + 2, 1); i += 3; break;
			case 8: pass.setVertexBuffer(n[i], objects[n[i + 1]], n[i + 2], n[i + 3] < 0 ? undefined : n[i + 3]); i += 4; break;
			case 9: pass.setIndexBuffer(objects[n[i]], "uint32", n[i + 1], n[i + 2] < 0 ? undefined : n[i + 2]); i += 3; break;
			case 10: pass.setViewport(f[i], f[i + 1], f[i + 2], f[i + 3], 0, 1); i += 4; break;
			case 11: pass.setScissorRect(n[i], n[i + 1], n[i + 2], n[i + 3]); i += 4; break;
			case 12: pass.draw(n[i], n[i + 1], 0, n[i + 2]); i += 3; break;
			case 13: pass.drawIndexed(n[i], n[i + 1], n[i + 2], n[i + 3], n[i + 4]); i += 5; break;
			case 14:
				for (let k = 0; k < n[i + 2]; k++) pass.drawIndexedIndirect(objects[n[i]], n[i + 1] + k * 20);
				i += 3;
				break;
			case 15: pass.dispatchWorkgroups(n[i], n[i + 1], n[i + 2]); i += 3; break;
			default: throw new Error(`command ${n[i - 1]} at ${i - 1}`);
		}
	}
	device.queue.submit([encoder.finish()]);
	forget();
}

// The mouse. The browser takes it back with Escape, mostly without telling of the key. It gives it again only a second after that, and only for a click
// or another key: until then the game goes on with the mouse as it is, and asks again with each of them.
let wantsLock = false, isAsking = false, tries = 0, lostAt = -Infinity;
const escape = 27;
const hasLock = () => document.pointerLockElement === canvas;
async function follow() {
	canvas.style.cursor = wantsLock ? "none" : "";
	if (!wantsLock && hasLock()) document.exitPointerLock();
	if (!wantsLock || hasLock() || isAsking) return;
	isAsking = true;
	try {
		// As the desktop version, without the acceleration of the system where the browser can.
		await canvas.requestPointerLock({ unadjustedMovement: true }).catch(e => { if (e.name !== "NotSupportedError") throw e; return canvas.requestPointerLock(); });
	} catch {
		if (++tries < 8) setTimeout(follow, 250);
	}
	isAsking = false;
}
const askAgain = () => { tries = 0; if (wantsLock && !hasLock()) follow(); };
const press = key => { app.exports.Key(key, true); app.exports.Key(key, false); };
document.addEventListener("pointerlockchange", () => {
	if (hasLock() === wantsLock) return;
	if (!wantsLock) return document.exitPointerLock();
	lostAt = performance.now();
	press(escape);
});

// By their place on the keyboard, as on the desktop.
const keys = { Space: 32, Escape: escape, Enter: 13, Tab: 9, Backspace: 8, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, ShiftLeft: 160, ShiftRight: 161,
	CapsLock: 20, PageUp: 33, PageDown: 34, End: 35, Home: 36, Insert: 45, Delete: 46, NumpadMultiply: 106, NumpadAdd: 107, NumpadSubtract: 109, NumpadDecimal: 110, NumpadDivide: 111, NumpadEnter: 13,
	Semicolon: 186, Equal: 187, Comma: 188, Minus: 189, Period: 190, Slash: 191, Backquote: 192, BracketLeft: 219, Backslash: 220, BracketRight: 221, Quote: 222, IntlBackslash: 226 };
const keyOf = code => keys[code] ?? (/^(Key.|Digit\d)$/.test(code) ? code.charCodeAt(code.length - 1) : /^Numpad\d$/.test(code) ? 96 + +code[6] : 0);

function listen() {
	const { Key, Button, Pointer, Wheel, Focus, Resize } = app.exports;
	const onKey = e => {
		const key = keyOf(e.code);
		if (!key || e.ctrlKey || e.metaKey || e.altKey) return;
		e.preventDefault();
		if (e.repeat || key === escape && performance.now() - lostAt < 300) return; // the same Escape once more
		if (key !== escape) askAgain();
		Key(key, true);
	};
	addEventListener("keydown", onKey);
	addEventListener("keyup", e => { const key = keyOf(e.code); if (key) Key(key, false); });
	const buttons = [1, 2, 3, 4, 5];
	canvas.addEventListener("mousedown", e => { e.preventDefault(); canvas.focus(); Focus(true); Button(buttons[e.button], true); askAgain(); });
	addEventListener("mouseup", e => Button(buttons[e.button], false));
	addEventListener("mousemove", e => Pointer(e.clientX, e.clientY, e.movementX, e.movementY));
	canvas.addEventListener("wheel", e => { e.preventDefault(); Wheel(-Math.sign(e.deltaY)); }, { passive: false });
	addEventListener("contextmenu", e => e.preventDefault());
	addEventListener("blur", () => Focus(false));
	addEventListener("focus", () => Focus(true));
	const measure = () => Resize(Math.max(1, innerWidth), Math.max(1, innerHeight), devicePixelRatio);
	addEventListener("resize", measure);
	measure();
}

try {
	const file = await fetch(new URL("data.json", import.meta.url));
	if (!file.ok) throw new Error(`data.json: ${file.status}`);
	data = await file.text();
	app = await instantiate(new URL("maverik.wasm", import.meta.url), { imports: { host }, onStdout: s => console.log(s.trimEnd()), onStderr: s => console.error(s.trimEnd()) });
	listen();
	app.exports.Start();
	say("");
	requestAnimationFrame(function frame(now) {
		if (lost) return;
		app.exports.Frame(now);
		requestAnimationFrame(frame);
	});
} catch (e) {
	if (note.textContent === "Loading…") say("The game did not start. Update your browser and try again.");
	throw e;
}
