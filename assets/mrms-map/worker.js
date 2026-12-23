// Runs the engine off the page: statistics and fill for any set of months, and the hours of one gauge.
let engine, urls, open;
const files = [null, null];
const ready = [false, false];
const shards = new Map();

const view = (Type, address, length) => new Type(engine.memory.buffer, address.value, length);
const get = (url) => fetch(url).then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`${r.status} ${url}`))));
const put = (buffer) => view(Uint8Array, engine.input).set(new Uint8Array(buffer));
const send = (message) =>
  postMessage(
    message,
    Object.values(message)
      .filter(ArrayBuffer.isView)
      .map((a) => a.buffer)
  );
const answer = () => ({ value: view(Float32Array, engine.value, 16384).slice(), field: view(Float32Array, engine.field, 241 * 154 * 4).slice() });

function shard(index) {
  const n = index >> 4;
  if (!shards.has(n))
    shards.set(
      n,
      get(`${urls.series}${n}.bin${urls.version}`).catch((e) => (shards.delete(n), Promise.reject(e)))
    );
  if (shards.size > 32) shards.delete(shards.keys().next().value);
  return shards.get(n);
}

// Sums by month. The second file needs the first one's counts, and only CC and RMSE need the second.
function load(half) {
  files[half] ??= (half ? load(0) : Promise.resolve())
    .then(() => get(half ? urls.second : urls.first))
    .then((buffer) => {
      put(buffer);
      engine.load_months(half);
      ready[half] = true;
      send({ type: "loaded" });
    })
    .catch((error) => {
      files[half] = null; // so the next request tries again
      throw error;
    });
  return files[half];
}

const tasks = {
  start({ module, base, ...rest }) {
    urls = rest;
    engine = new WebAssembly.Instance(module, {}).exports;
    put(base);
    engine.load_base();
    engine.select_all(0);
    engine.fill();
    const segments = view(Int32Array, engine.segments, 1)[0];
    send({
      type: "map",
      gauges: view(Int32Array, engine.gauges, 1)[0],
      coast: view(Int32Array, engine.coast, 1)[0],
      segments,
      segment: view(Uint16Array, engine.segment, segments * 4).slice(),
      x: view(Float32Array, engine.gx, 16384).slice(),
      y: view(Float32Array, engine.gy, 16384).slice(),
      network: view(Uint8Array, engine.network, 16384).slice(),
      ...answer(),
    });
    load(1).catch(() => {});
  },

  // Statistics and fill for a metric over months given as three words of bits.
  async select({ metric, months, all }) {
    const half = metric ? 1 : 0;
    if (all && !ready[half]) engine.select_all(metric);
    else {
      await load(half);
      engine.select_months(metric, ...months);
    }
    const count = engine.fill();
    send({ type: "select", metric, count, ...answer() });
  },

  prefetch({ index }) {
    shard(index).catch(() => {});
  },

  // What the charts of one gauge show over hours from..to, in `bar`-hour sums and `line`-hour steps.
  async gauge({ index, from, to, bar, line, months, starts }) {
    if (open !== index) {
      const buffer = await shard(index);
      put(buffer);
      engine.load_series(index & 15, buffer.byteLength);
      open = index;
    }
    const label = new DataView(engine.memory.buffer, engine.label.value, 28);
    const id = String.fromCharCode(...new Uint8Array(engine.memory.buffer, engine.label.value + 12, 16)).replace(/\0+$/, "");
    const bins = (start, step) => view(Float32Array, engine.bin, 2 * engine.bins(start, to, step)).slice();
    const first = from - (from % Math.min(bar, 24)); // so that a day's bar starts at midnight
    const least = Math.max(1, line * 2);
    view(Int32Array, engine.input, 72).set(starts);
    send({
      type: "gauge",
      index,
      from,
      to,
      first,
      bar,
      line,
      id,
      net: label.getInt16(0, true),
      elevation: label.getInt16(2, true),
      bars: bins(first, bar),
      lines: bins(from, line),
      gaps: view(Int32Array, engine.gap, 2 * engine.gaps(from, to, least)).slice(),
      pairs: view(Uint16Array, engine.pair, 2 * engine.pairs(from, to, ...months, engine.input.value)).slice(),
      summary: view(Float32Array, engine.summary, 4).slice(),
    });
  },
};

onmessage = ({ data }) =>
  Promise.resolve(tasks[data.type](data)).catch((error) => postMessage({ type: "error", during: data.type, message: String(error) }));
