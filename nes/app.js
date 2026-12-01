/* NES emulator front end: touch controls, ROM loading and saves.
   Emulation core is JSNES (vendor/jsnes.min.js, Apache-2.0). */
(function () {
	"use strict";

	var $ = function (id) { return document.getElementById(id); };
	var screenEl = $("screen");
	var fileInput = $("file");
	var C = jsnes.Controller;
	var BUTTONS = {
		A: C.BUTTON_A, B: C.BUTTON_B, SELECT: C.BUTTON_SELECT, START: C.BUTTON_START,
		UP: C.BUTTON_UP, DOWN: C.BUTTON_DOWN, LEFT: C.BUTTON_LEFT, RIGHT: C.BUTTON_RIGHT
	};

	var SRAM_START = 0x6000, SRAM_SIZE = 0x2000;
	var sram = new Uint8Array(SRAM_SIZE);
	var sramTimer = null;
	var romId = null;       // hash of the loaded ROM, used to key saves
	var running = false;
	var pausedByUser = false;

	/* ---------- toast ---------- */
	var toastTimer;
	function toast(msg) {
		var t = $("toast");
		t.textContent = msg;
		t.classList.add("show");
		clearTimeout(toastTimer);
		toastTimer = setTimeout(function () { t.classList.remove("show"); }, 2600);
	}

	/* ---------- storage (IndexedDB for big things, localStorage for SRAM) ---------- */
	var dbPromise = null;
	function db() {
		if (!dbPromise) {
			dbPromise = new Promise(function (resolve, reject) {
				var req = indexedDB.open("nes-emulator", 1);
				req.onupgradeneeded = function () { req.result.createObjectStore("kv"); };
				req.onsuccess = function () { resolve(req.result); };
				req.onerror = function () { reject(req.error); };
			});
		}
		return dbPromise;
	}
	function idb(mode, fn) {
		return db().then(function (d) {
			return new Promise(function (resolve, reject) {
				var tx = d.transaction("kv", mode);
				var req = fn(tx.objectStore("kv"));
				tx.oncomplete = function () { resolve(req.result); };
				tx.onerror = tx.onabort = function () { reject(tx.error); };
			});
		});
	}
	function idbGet(key) { return idb("readonly", function (s) { return s.get(key); }); }
	function idbSet(key, val) { return idb("readwrite", function (s) { return s.put(val, key); }); }

	function hash(bytes) { // FNV-1a
		var h = 0x811c9dc5;
		for (var i = 0; i < bytes.length; i++) {
			h ^= bytes[i];
			h = Math.imul(h, 0x01000193);
		}
		return (h >>> 0).toString(16) + "-" + bytes.length;
	}
	function toB64(bytes) {
		var s = "";
		for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
		return btoa(s);
	}
	function fromB64(str) {
		var s = atob(str), out = new Uint8Array(s.length);
		for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
		return out;
	}

	function flushSram() {
		clearTimeout(sramTimer);
		sramTimer = null;
		if (!romId) return;
		try { localStorage.setItem("nes-sram:" + romId, toB64(sram)); } catch (e) { /* storage full or blocked */ }
	}
	function onBatteryRamWrite(address, value) {
		sram[address - SRAM_START] = value;
		if (!sramTimer && browser.nes.rom && browser.nes.rom.batteryRam) {
			sramTimer = setTimeout(flushSram, 500);
		}
	}
	function injectSram() {
		var mem = browser.nes.cpu.mem;
		for (var i = 0; i < SRAM_SIZE; i++) mem[SRAM_START + i] = sram[i];
	}

	/* ---------- emulator ---------- */
	// The core produces sound at 44.1 kHz. Ask for an audio output at that same
	// rate (the browser resamples for the real device); otherwise a faster
	// device drains the buffer early and the game speeds up to keep it fed.
	var NativeAudioContext = window.AudioContext || window.webkitAudioContext;
	if (NativeAudioContext) {
		window.AudioContext = function () {
			try { return new NativeAudioContext({ sampleRate: 44100 }); }
			catch (e) { return new NativeAudioContext(); }
		};
	}

	var browser = new jsnes.Browser({
		container: screenEl,
		onBatteryRamWrite: onBatteryRamWrite,
		onError: function (e) {
			console.error(e);
			running = false;
			syncUi();
			toast("The emulator hit an error: " + (e && e.message ? e.message : e));
		}
	});

	// Speed limit: never emulate faster than real time, whatever the audio
	// side asks for. Allows a small burst to catch up after a hiccup.
	(function () {
		var timer = browser._frameTimer;
		var generate = timer.generateFrame.bind(timer);
		var budget = 1, last = performance.now();
		timer.generateFrame = function () {
			var now = performance.now();
			budget = Math.min(4, budget + (now - last) * 0.0615); // 61.5 frames per second
			last = now;
			if (budget < 1) return;
			budget -= 1;
			generate();
		};
		// After a stall (laptop asleep, window covered, a long idle) the timer
		// believes it owes every frame it missed. Drop that backlog rather than
		// trying to replay it; likewise if it has drifted ahead of the clock.
		var animate = timer.onAnimationFrame;
		timer.onAnimationFrame = function (time) {
			if (timer.lastFrameTime) {
				var behind = (time - timer.lastFrameTime) / timer.interval;
				if (behind > 4 || behind < -4) {
					timer.lastFrameTime = time - (time % timer.interval) - timer.interval;
				}
			}
			animate(time);
		};
	})();

	function releaseAll() {
		Object.keys(BUTTONS).forEach(function (name) {
			browser.nes.buttonUp(1, BUTTONS[name]);
			btnEls[name].classList.remove("on");
		});
		pointers = {};
		held = {};
	}

	/* ---------- keyboard: arrow keys to move, A = A, S = B ---------- */
	browser.keyboard.keys = {
		38: [1, C.BUTTON_UP, "Up"],
		40: [1, C.BUTTON_DOWN, "Down"],
		37: [1, C.BUTTON_LEFT, "Left"],
		39: [1, C.BUTTON_RIGHT, "Right"],
		65: [1, C.BUTTON_A, "A"],
		83: [1, C.BUTTON_B, "S"],
		13: [1, C.BUTTON_START, "Enter"],
		16: [1, C.BUTTON_SELECT, "Shift"]
	};

	function syncUi() {
		var loaded = !!romId;
		document.body.classList.toggle("has-game", loaded);
		["btn-pause", "btn-reset", "btn-save", "btn-restore"].forEach(function (id) { $(id).disabled = !loaded; });
		$("btn-pause").textContent = running || !loaded ? "Pause" : "Resume";
	}
	function start() { if (romId && !running) { browser.start(); running = true; } syncUi(); }
	function stop() { if (running) { browser.stop(); running = false; } flushSram(); syncUi(); }

	function loadRom(bytes, name, remember) {
		if (bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b) {
			toast("That's a zip file. Unzip it in the Files app first, then pick the .nes file inside.");
			return false;
		}
		if (!(bytes[0] === 0x4e && bytes[1] === 0x45 && bytes[2] === 0x53 && bytes[3] === 0x1a)) {
			toast("That doesn't look like an NES ROM (.nes) file.");
			return false;
		}
		stop();
		var prev = romId;
		romId = null;
		try {
			browser.nes.loadROM(bytes);
		} catch (e) {
			console.error(e);
			toast("Couldn't load that ROM: " + (e && e.message ? e.message : e));
			// Put the previous game back, if there was one.
			if (prev) { romId = prev; browser.nes.reloadROM(); injectSram(); start(); }
			syncUi();
			return false;
		}
		romId = hash(bytes);
		sram = new Uint8Array(SRAM_SIZE);
		try {
			var saved = localStorage.getItem("nes-sram:" + romId);
			if (saved) sram = fromB64(saved);
		} catch (e) { /* ignore */ }
		injectSram();
		$("game-name").textContent = name.replace(/\.nes$/i, "");
		document.title = name.replace(/\.nes$/i, "") + " - NES Emulator";
		pausedByUser = false;
		browser.fitInParent();
		start();
		if (remember) {
			idbSet("rom", { name: name, data: bytes }).catch(function () {});
		}
		return true;
	}

	/* ---------- toolbar ---------- */
	function pickFile() { fileInput.value = ""; fileInput.click(); }
	$("btn-load").addEventListener("click", pickFile);
	$("btn-load-big").addEventListener("click", pickFile);
	fileInput.addEventListener("change", function () {
		var f = fileInput.files && fileInput.files[0];
		if (!f) return;
		var r = new FileReader();
		r.onload = function () { loadRom(new Uint8Array(r.result), f.name, true); };
		r.onerror = function () { toast("Couldn't read that file."); };
		r.readAsArrayBuffer(f);
	});

	$("btn-pause").addEventListener("click", function () {
		if (running) { pausedByUser = true; stop(); } else { pausedByUser = false; start(); }
	});
	$("btn-reset").addEventListener("click", function () {
		if (!romId) return;
		flushSram();
		browser.nes.reloadROM();
		injectSram();
		pausedByUser = false;
		start();
		toast("Game reset");
	});
	$("btn-save").addEventListener("click", function () {
		if (!romId) return;
		var json;
		try { json = JSON.stringify(browser.nes.toJSON()); }
		catch (e) { toast("Couldn't save state."); return; }
		idbSet("state:" + romId, json).then(
			function () { toast("State saved"); },
			function () { toast("Couldn't save state (storage unavailable)."); }
		);
	});
	$("btn-restore").addEventListener("click", function () {
		if (!romId) return;
		idbGet("state:" + romId).then(function (json) {
			if (!json) { toast("No saved state for this game yet"); return; }
			try {
				browser.nes.fromJSON(JSON.parse(json));
				// Keep our copy of the cartridge save in step with the restored state.
				var mem = browser.nes.cpu.mem;
				for (var i = 0; i < SRAM_SIZE; i++) sram[i] = mem[SRAM_START + i];
				if (browser.nes.rom.batteryRam) flushSram();
				pausedByUser = false;
				start();
				toast("State loaded");
			} catch (e) {
				console.error(e);
				toast("That saved state couldn't be loaded.");
			}
		}, function () { toast("Couldn't read saved state."); });
	});

	// Keys can get stuck "held" when the browser never reports the release:
	// shortcuts like Cmd+S, or switching window mid-press. Ignore shortcut
	// combinations and let go of everything when focus is lost.
	window.addEventListener("keydown", function (e) {
		if (e.metaKey || e.ctrlKey || e.altKey) e.stopPropagation();
	}, true);
	window.addEventListener("keyup", function (e) {
		if (e.key === "Meta" || e.key === "Control" || e.key === "Alt") releaseAll();
	}, true);
	window.addEventListener("blur", releaseAll);

	/* ---------- touch controls ---------- */
	var pointers = {};   // pointerId -> {x, y, dpad: bool}
	var held = {};       // button name -> true
	var dpadEl = $("dpad");
	var btnEls = {};
	Array.prototype.forEach.call(document.querySelectorAll("[data-btn]"), function (el) {
		btnEls[el.getAttribute("data-btn")] = el;
	});

	function dpadButtons(x, y, out) {
		var r = dpadEl.getBoundingClientRect();
		var dx = x - (r.left + r.width / 2), dy = y - (r.top + r.height / 2);
		var dist = Math.sqrt(dx * dx + dy * dy);
		if (dist < r.width * 0.1) return; // dead zone in the middle
		// 8-way: each direction is on when within 67.5 degrees of its axis
		var a = Math.atan2(dy, dx) * 180 / Math.PI; // 0 = right, 90 = down
		if (Math.abs(a) < 67.5) out.RIGHT = true;
		if (Math.abs(a) > 112.5) out.LEFT = true;
		if (a > 22.5 && a < 157.5) out.DOWN = true;
		if (a < -22.5 && a > -157.5) out.UP = true;
	}

	function refreshButtons() {
		var now = {};
		Object.keys(pointers).forEach(function (id) {
			var p = pointers[id];
			if (p.dpad) { dpadButtons(p.x, p.y, now); return; }
			var el = document.elementFromPoint(p.x, p.y);
			el = el && el.closest ? el.closest("[data-btn]") : null;
			if (el) now[el.getAttribute("data-btn")] = true;
		});
		Object.keys(BUTTONS).forEach(function (name) {
			if (now[name] && !held[name]) browser.nes.buttonDown(1, BUTTONS[name]);
			else if (!now[name] && held[name]) browser.nes.buttonUp(1, BUTTONS[name]);
			btnEls[name].classList.toggle("on", !!now[name]);
		});
		held = now;
	}

	Array.prototype.forEach.call(document.querySelectorAll("[data-pad]"), function (pad) {
		pad.addEventListener("pointerdown", function (e) {
			e.preventDefault();
			try { pad.setPointerCapture(e.pointerId); } catch (err) { /* not capturable */ }
			pointers[e.pointerId] = { x: e.clientX, y: e.clientY, dpad: !!(e.target.closest && e.target.closest(".dpad")) };
			refreshButtons();
		});
		pad.addEventListener("pointermove", function (e) {
			var p = pointers[e.pointerId];
			if (!p) return;
			p.x = e.clientX; p.y = e.clientY;
			refreshButtons();
		});
		function end(e) {
			if (!pointers[e.pointerId]) return;
			delete pointers[e.pointerId];
			refreshButtons();
		}
		pad.addEventListener("pointerup", end);
		pad.addEventListener("pointercancel", end);
		pad.addEventListener("lostpointercapture", end);
		// Stop iOS from scrolling, zooming or showing the magnifier on the pads.
		pad.addEventListener("touchstart", function (e) { e.preventDefault(); }, { passive: false });
		pad.addEventListener("contextmenu", function (e) { e.preventDefault(); });
	});
	document.addEventListener("gesturestart", function (e) { e.preventDefault(); });

	/* ---------- audio unlock (iOS only starts sound from a tap) ---------- */
	function unlockAudio() {
		var ctx = browser._speakers && browser._speakers.audioCtx;
		if (ctx && ctx.state !== "running") ctx.resume().catch(function () {});
	}
	["touchend", "pointerup", "click", "keydown"].forEach(function (ev) {
		document.addEventListener(ev, unlockAudio, true);
	});

	/* ---------- page lifecycle ---------- */
	document.addEventListener("visibilitychange", function () {
		if (document.hidden) { releaseAll(); stop(); }
		else if (romId && !pausedByUser) start();
	});
	window.addEventListener("pagehide", flushSram);
	window.addEventListener("resize", function () { browser.fitInParent(); });
	window.addEventListener("orientationchange", function () {
		setTimeout(function () { browser.fitInParent(); }, 250);
	});

	/* ---------- restore the last game ---------- */
	syncUi();
	idbGet("rom").then(function (rec) {
		if (rec && rec.data && !romId) loadRom(new Uint8Array(rec.data), rec.name || "game.nes", false);
	}).catch(function () {});

	window.nesApp = { browser: browser, loadRom: loadRom }; // handy for debugging
})();
