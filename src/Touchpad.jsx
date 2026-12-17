import { useEffect, useRef, useState } from "react";
import { KeycodeGrid } from "./Studio.jsx";
import { usageFromEvent, usageName } from "./keycodes.js";

/*
 * The NEXUS Touchpad's shortcut pad: its pages of up to 12 buttons, read,
 * changed and saved over the touchpad's own USB serial port.
 *
 * Not the trackball's shell (device.js): the touchpad speaks a small line
 * protocol of its own, each line answered "ok" or "ERR <why>". The firmware
 * side is src/deck.c and src/deck_text.c in the nexus-touchpad repo:
 *
 *   ?      the pages: a header, "P <page> <n> <name>" and its "K" lines, "."
 *   I      the icons: "I <icon> <hex>" (40 x 40, 4-bit alpha), then "."
 *   B      start an upload from the pages as they are
 *   P / K  lines of the upload
 *   S      check it, keep it, show it
 *   D      back to the pages the firmware starts with
 */

const PORT = { usbVendorId: 0x1d50, usbProductId: 0x615f };
const LABEL_MAX = 11;
const RUN_MAX = 47;
const RUN_OK = /^[a-zA-Z0-9 .\-_/?:\\=&]*$/;   // what the touchpad can type
const LABEL_OK = /^[\x20-\x7e]*$/;             // what its font has
const MODS = [["Ctrl", 1], ["Shift", 2], ["Alt", 4], ["Win", 8]];

// The touchpad's own key colours (K_* in its deck.h), as RGB.
const COLOURS = [
  [10, 132, 255], [94, 92, 230], [191, 90, 242], [255, 55, 95], [255, 69, 58], [255, 149, 0],
  [214, 170, 0], [40, 180, 80], [0, 175, 160], [40, 160, 190], [172, 142, 104], [88, 88, 92],
];
const to565 = ([r, g, b]) => ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3);
const css565 = (c) => {
  const r = (c >> 11) & 31, g = (c >> 5) & 63, b = c & 31;
  return `rgb(${(r << 3) | (r >> 2)},${(g << 2) | (g >> 4)},${(b << 3) | (b >> 2)})`;
};

/** A key as the touchpad stores it, read out loud: "Ctrl+Shift+B". */
function keyLabel(key) {
  const mods = MODS.filter(([, bit]) => (key >>> 24) & (bit | (bit << 4))).map(([n]) => n);
  return [...mods, usageName(key & 0xffffff) ?? "?"].join("+");
}

// --- the port -----------------------------------------------------------------

/** One serial port, a line at a time. */
class Link {
  constructor(port) {
    this.port = port;
    this.lines = [];
    this.wake = null;
    this.closed = false;
  }

  async open() {
    await this.port.open({ baudRate: 115200 });
    await this.port.setSignals?.({ dataTerminalReady: true });
    this.reader = this.port.readable.getReader();
    this.writer = this.port.writable.getWriter();
    this.done = this.pump();
  }

  async pump() {
    const dec = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { value, done } = await this.reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          this.lines.push(buf.slice(0, i).replace(/\r$/, ""));
          buf = buf.slice(i + 1);
        }
        this.wake?.();
      }
    } catch { /* unplugged */ }
    this.closed = true;
    this.wake?.();
  }

  async line(ms = 4000) {
    const end = Date.now() + ms;
    while (!this.lines.length) {
      if (this.closed) throw new Error("The touchpad went away");
      const left = end - Date.now();
      if (left <= 0) throw new Error("The touchpad didn't answer");
      await new Promise((r) => { this.wake = r; setTimeout(r, left); });
      this.wake = null;
    }
    return this.lines.shift();
  }

  send(text) { return this.writer.write(new TextEncoder().encode(text + "\n")); }

  /** A command answered by one line: "ok", or an error naming the line. */
  async ask(text) {
    await this.send(text);
    const a = await this.line();
    if (a !== "ok") throw new Error(`${a.replace(/^ERR /, "")} (${text.split("\t")[0]})`);
  }

  /** A command answered by lines up to ".". */
  async list(text) {
    await this.send(text);
    const out = [];
    for (let l; (l = await this.line()) !== ".";) out.push(l);
    return out;
  }

  async close() {
    try { await this.reader.cancel(); } catch { /* gone */ }
    await this.done;
    try { this.reader.releaseLock(); this.writer.releaseLock(); await this.port.close(); } catch { /* gone */ }
  }
}

function parsePages(lines) {
  if (!/^NEXUS-DECK 1 /.test(lines[0] ?? "")) throw new Error("That port isn't a NEXUS Touchpad's shortcut editor");
  const pages = [];
  for (const l of lines.slice(1)) {
    let m;
    if ((m = l.match(/^P (\d+) (\d+) (.*)$/))) pages[+m[1]] = { name: m[3], keys: [] };
    else if ((m = l.match(/^K (\d+) (\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) ([^\t]*)\t?(.*)$/))) {
      pages[+m[1]].keys[+m[2]] = {
        label: m[6], icon: +m[3], color: parseInt(m[4], 16), key: parseInt(m[5], 16) >>> 0, run: m[7],
      };
    }
  }
  return pages;
}

function parseIcons(lines) {
  return lines.map((l) => {
    const hex = l.split(" ")[2] ?? "", a = new Uint8Array(1600);
    for (let i = 0; i < 800; i++) {
      const b = parseInt(hex.substr(i * 2, 2), 16) || 0;
      a[i * 2] = b >> 4;
      a[i * 2 + 1] = b & 15;
    }
    return a;
  });
}

/** What's wrong with the pages before they go, or null. */
function problem(pages) {
  for (const [p, pg] of pages.entries()) {
    if (!pg.name.trim()) return `Page ${p + 1} needs a name`;
    for (const [i, k] of pg.keys.entries()) {
      const where = `${pg.name}, button ${i + 1}`;
      if (!k.label.trim()) return `${where} needs a label`;
      if (k.label.length > LABEL_MAX || !LABEL_OK.test(k.label)) return `${where}: the label`;
      if (k.run && (!RUN_OK.test(k.run) || k.run.length > RUN_MAX)) return `${where}: the app or link`;
      if (!k.run && !(k.key & 0xffff)) return `${where} needs a key`;
    }
  }
  return null;
}

// --- drawing --------------------------------------------------------------------

/** An icon as the touchpad draws it: white, its alpha from the device. */
function Icon({ bits, size = 40 }) {
  const ref = useRef(null);
  useEffect(() => {
    const ctx = ref.current?.getContext("2d");
    if (!ctx || !bits) return;
    const img = ctx.createImageData(40, 40);
    for (let p = 0; p < 1600; p++) img.data.set([255, 255, 255, Math.round((bits[p] * 255) / 15)], p * 4);
    ctx.putImageData(img, 0, 0);
  }, [bits]);
  return <canvas ref={ref} width={40} height={40} style={{ width: size, height: size }} aria-hidden="true" />;
}

// --- the view ---------------------------------------------------------------------

export default function Touchpad({ onNote }) {
  const link = useRef(null);
  const [state, setState] = useState("idle");       // idle | busy | ready
  const [pages, setPages] = useState([]);
  const [icons, setIcons] = useState([]);
  const [cur, setCur] = useState(0);
  const [sel, setSel] = useState(-1);
  const [dirty, setDirty] = useState(false);
  const [listening, setListening] = useState(false);

  useEffect(() => () => { link.current?.close(); }, []);
  useEffect(() => {
    if (!dirty) return undefined;
    const stop = (e) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", stop);
    return () => window.removeEventListener("beforeunload", stop);
  }, [dirty]);

  const load = async (l = link.current) => {
    const next = parsePages(await l.list("?"));
    if (!icons.length) setIcons(parseIcons(await l.list("I")));
    setPages(next);
    setCur((c) => Math.min(c, next.length - 1));
    setSel(-1);
    setDirty(false);
  };

  const connect = async () => {
    setState("busy");
    onNote(null);
    try {
      const l = new Link(await navigator.serial.requestPort({ filters: [PORT] }));
      await l.open();
      link.current = l;
      await load(l);
      l.done.then(() => { link.current = null; setState("idle"); onNote("The touchpad was disconnected"); });
      setState("ready");
    } catch (e) {
      await link.current?.close();
      link.current = null;
      setState("idle");
      if (e.name !== "NotFoundError") onNote(e.message);
    }
  };

  const disconnect = () => link.current?.close();

  const edit = (fn) => {
    setPages((ps) => {
      const next = structuredClone(ps);
      fn(next[cur], next);
      return next;
    });
    setDirty(true);
  };
  const editKey = (fn) => edit((pg) => fn(pg.keys[sel]));

  const save = async () => {
    const bad = problem(pages);
    if (bad) { onNote(bad); return; }
    setState("busy");
    try {
      const l = link.current;
      await l.ask("B");
      for (const [p, pg] of pages.entries()) {
        await l.ask(`P ${p} ${pg.keys.length} ${pg.name}`);
        for (const [i, k] of pg.keys.entries()) {
          const key = (k.run ? 0 : k.key).toString(16).padStart(8, "0");
          await l.ask(`K ${p} ${i} ${k.icon} ${k.color.toString(16).padStart(4, "0")} ${key} ${k.label}\t${k.run}`);
        }
      }
      await l.ask("S");
      await load();
      onNote("Saved on the touchpad");
    } catch (e) {
      onNote(`Not saved: ${e.message}`);
    }
    setState(link.current ? "ready" : "idle");
  };

  const reset = async () => {
    if (!confirm("Put every shortcut page back to how the touchpad's firmware starts them?")) return;
    setState("busy");
    try {
      await link.current.ask("D");
      await load();
      onNote("Back to the defaults");
    } catch (e) {
      onNote(e.message);
    }
    setState(link.current ? "ready" : "idle");
  };

  if (state !== "ready" && !pages.length) {
    return (
      <section className="surface tp-intro">
        <h3 className="surface__title">NEXUS Touchpad shortcuts</h3>
        <p className="ctl__hint">
          Plug the touchpad into this computer with USB, then connect and pick “NEXUS Touchpad”.
          Rename its pages and change what every button shows and sends: a key combo, a media key,
          or an app or link to open. Nothing changes on the touchpad until you save, and it keeps
          what you save through restarts and firmware updates.
        </p>
        {!navigator.serial ? (
          <p className="warn">This browser can't talk to USB serial ports. Use Chrome or Edge.</p>
        ) : (
          <div className="row">
            <button className="btn btn--primary" onClick={connect} disabled={state === "busy"}>
              {state === "busy" ? "Connecting…" : "Connect over USB"}
            </button>
          </div>
        )}
      </section>
    );
  }

  const pg = pages[cur];
  const k = pg?.keys[sel];
  const busy = state !== "ready";

  return (
    <div className="tp">
      <div className="row row--wrap tp-bar">
        <div className="row row--wrap" role="tablist" aria-label="Pages">
          {pages.map((p, i) => (
            <button key={i} role="tab" aria-selected={i === cur}
                    className={"pill" + (i === cur ? " is-active" : "")}
                    onClick={() => { setCur(i); setSel(-1); }}>
              {p.name || `Page ${i + 1}`}
            </button>
          ))}
        </div>
        <div className="bar__spacer" />
        <span className="ctl__hint">{dirty ? "Unsaved changes" : "Saved on the touchpad"}</span>
        <button className="btn btn--primary" onClick={save} disabled={busy || !dirty}>
          {state === "busy" ? "Working…" : "Save to touchpad"}
        </button>
        <button className="btn btn--danger" onClick={reset} disabled={busy}>Reset to defaults</button>
        <button className="btn btn--ghost" onClick={disconnect}>Disconnect</button>
      </div>

      <div className="tp-layout">
        <section className="tp-pad" aria-label="The touchpad's page">
          <input className="tp-pad__name" maxLength={LABEL_MAX} spellCheck={false} aria-label="Page name"
                 value={pg.name}
                 onChange={(e) => edit((p) => { p.name = e.target.value.replace(/[^\x20-\x7e]/g, ""); })} />
          <div className="tp-grid">
            {pg.keys.map((key, i) => (
              <button key={i} type="button" className={"tp-key" + (i === sel ? " is-active" : "")}
                      style={{ background: css565(key.color) }}
                      title={key.run ? `Opens ${key.run}` : keyLabel(key.key)}
                      onClick={() => setSel(i)}>
                <Icon bits={icons[key.icon]} />
                <span>{key.label}</span>
              </button>
            ))}
            {pg.keys.length < 12 && (
              <button type="button" className="tp-key tp-key--add" title="Add a button"
                      onClick={() => {
                        edit((p) => p.keys.push({ label: "New", icon: 0, color: to565(COLOURS[0]), key: 0x00070004, run: "" }));
                        setSel(pg.keys.length);
                      }}>
                +
              </button>
            )}
          </div>
          <p className="ctl__hint">
            {pg.keys.length >= 12
              ? "This page is full (12). Remove a button to add a new one, or change one in place. "
              : ""}
            On the touchpad itself, hold a button to swap it for a built-in one.
          </p>
        </section>

        <section className="surface tp-edit">
          {!k ? (
            <>
              <h3 className="surface__title">Pick a button</h3>
              <p className="ctl__hint">Click a button on the left to change it, or + to add one.</p>
            </>
          ) : (
            <>
              {/* At the top, not under the key list: down there Remove sat below the
                  fold, looking like every other pill, and could not be found. */}
              <div className="row row--wrap tp-edit__head">
                <h3 className="surface__title">Button {sel + 1}</h3>
                <div className="bar__spacer" />
                <button className="pill" disabled={sel === 0} aria-label="Move left"
                        onClick={() => { edit((p) => { [p.keys[sel - 1], p.keys[sel]] = [p.keys[sel], p.keys[sel - 1]]; }); setSel(sel - 1); }}>
                  ← Move
                </button>
                <button className="pill" disabled={sel === pg.keys.length - 1} aria-label="Move right"
                        onClick={() => { edit((p) => { [p.keys[sel + 1], p.keys[sel]] = [p.keys[sel], p.keys[sel + 1]]; }); setSel(sel + 1); }}>
                  Move →
                </button>
                <button className="btn btn--danger"
                        onClick={() => { edit((p) => { p.keys.splice(sel, 1); }); setSel(-1); }}>
                  Remove button
                </button>
              </div>

              <div className="ctl">
                <label className="ctl__label" htmlFor="tp-label">Label</label>
                <input id="tp-label" className="search" maxLength={LABEL_MAX} spellCheck={false}
                       value={k.label}
                       onChange={(e) => editKey((key) => { key.label = e.target.value.replace(/[^\x20-\x7e]/g, ""); })} />
              </div>

              <div className="ctl">
                <span className="ctl__label">Icon</span>
                <div className="tp-icons">
                  {icons.map((bits, i) => (
                    <button key={i} type="button" className={"tp-icon" + (i === k.icon ? " is-active" : "")}
                            aria-label={`Icon ${i + 1}`} onClick={() => editKey((key) => { key.icon = i; })}>
                      <Icon bits={bits} size={32} />
                    </button>
                  ))}
                </div>
              </div>

              <div className="ctl">
                <span className="ctl__label">Colour</span>
                <div className="row row--wrap">
                  {COLOURS.map((c) => {
                    const v = to565(c);
                    return (
                      <button key={v} type="button" className={"tp-swatch" + (v === k.color ? " is-active" : "")}
                              style={{ background: css565(v) }} aria-label={css565(v)}
                              onClick={() => editKey((key) => { key.color = v; })} />
                    );
                  })}
                  <input type="color" className="tp-swatch tp-swatch--any" title="Any colour"
                         onChange={(e) => {
                           const h = e.target.value;
                           editKey((key) => { key.color = to565([1, 3, 5].map((i) => parseInt(h.substr(i, 2), 16))); });
                         }} />
                </div>
              </div>

              <div className="ctl">
                <span className="ctl__label">Does</span>
                <div className="row row--wrap">
                  <button className={"pill" + (!k.run ? " is-active" : "")}
                          onClick={() => editKey((key) => { key.run = ""; if (!(key.key & 0xffff)) key.key = 0x00070004; })}>
                    Sends a key
                  </button>
                  <button className={"pill" + (k.run ? " is-active" : "")}
                          onClick={() => editKey((key) => { key.run = key.run || "notepad"; })}>
                    Opens an app or link
                  </button>
                </div>
              </div>

              {k.run ? (
                <div className="ctl">
                  <label className="ctl__label" htmlFor="tp-run">Typed into Windows' Run box (Win+R)</label>
                  <input id="tp-run" className="search" maxLength={RUN_MAX} spellCheck={false}
                         placeholder="notepad, https://example.com, spotify:" value={k.run}
                         onChange={(e) => { if (RUN_OK.test(e.target.value)) editKey((key) => { key.run = e.target.value; }); }} />
                  <p className="ctl__hint">
                    A program, a link or an app's own link. Letters, digits, spaces and . - _ / : \ ? = &amp;
                    (typed on a US layout). Apps open only if they're installed.
                  </p>
                </div>
              ) : (
                <>
                  <div className="ctl">
                    <span className="ctl__label">Sends <strong>{keyLabel(k.key)}</strong></span>
                    <div className="row row--wrap">
                      {MODS.map(([name, bit]) => (
                        <button key={name} className={"pill" + ((k.key >>> 24) & bit ? " is-active" : "")}
                                onClick={() => editKey((key) => { key.key = (key.key ^ (bit << 24)) >>> 0; })}>
                          {name}
                        </button>
                      ))}
                      <button className={"btn" + (listening ? " btn--primary" : "")}
                              onClick={() => setListening(true)} onBlur={() => setListening(false)}
                              onKeyDown={(e) => {
                                if (!listening) return;
                                const u = usageFromEvent(e);
                                if (!u) return;            // a modifier alone: wait for the key
                                e.preventDefault();
                                const held = (e.ctrlKey ? 1 : 0) | (e.shiftKey ? 2 : 0) | (e.altKey ? 4 : 0) | (e.metaKey ? 8 : 0);
                                editKey((key) => { key.key = (((held | ((key.key >>> 24) & 15)) << 24) | u) >>> 0; });
                                setListening(false);
                              }}>
                        {listening ? "Press the combo…" : "Record a combo"}
                      </button>
                    </div>
                    <p className="ctl__hint">
                      Tick the modifiers, or hold them while recording. Windows keeps Win shortcuts
                      (Win+D…) from the browser: tick Win, then record the letter.
                    </p>
                  </div>
                  <KeycodeGrid id="tp-key" label="Or pick the key" value={k.key & 0xffffff}
                               onChange={(u) => editKey((key) => { key.key = ((key.key & 0xff000000) | u) >>> 0; })} />
                </>
              )}

            </>
          )}
        </section>
      </div>
    </div>
  );
}
